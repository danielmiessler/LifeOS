#!/usr/bin/env bun
/**
 * @version 1.0.6.13
 * ISASync.hook.ts — ISA → work.json sync via PostToolUse
 *
 * TRIGGER: PostToolUse (Write, Edit, MultiEdit, Read)
 *
 * v4.1.0 (PRD → ISA rename): the per-session artifact is now ISA.md.
 * Sessions created before v4.1.0 still ship a PRD.md; this hook reads either,
 * preferring ISA.md when both exist (legacy behavior — there should never be
 * both for a single session).
 *
 * v6.9.0 (Resume After Complete): Read events on ISA files now bump
 * lastToolActivity via the slug-keyed path so reading a complete ISA
 * registers as a heartbeat for that ISA's slug. Read NEVER writes back to
 * the file — only Write/Edit/MultiEdit do.
 *
 * - Write/Edit/MultiEdit on ISA.md (or legacy PRD.md) → full sync; auto-rewind fires inside syncToWorkJson
 * - Read on ISA.md → bump lastToolActivity on the slug, rebind sessionUUID, debounced
 *
 * v1.5.0 (hook-fed phase strip): on any write whose DERIVED ascent state
 * changed for this session, emit a `<lifeos-ascent-delta>` block carrying the
 * exact response-format phase strip, computed from the same deriveAscent()
 * every dashboard surface reads. The model echoes it verbatim, as it does
 * for the 🧠 MEMORY and ⚙️ SYSTEM lines. A shared source keeps the response
 * and dashboard in sync. Without an ISA write, the hook emits no strip, so
 * an unregistered run cannot report a phase absent from the board.
 *
 * v1.7.0 (derived progress): `progress:` is counted from the checkboxes on every
 * write (derivedProgress), never trusted from the hand-kept frontmatter value; drift is logged
 * to OBSERVABILITY/isa-progress-mismatch.jsonl. The file is not rewritten.
 *
 * v1.6.0 (herdr sidebar): the same derived state also reports `isa=<done>/<total>`
 * and `phase=<ascent label>` to the herdr workspace this pane owns, so the
 * sidebar's spaces row carries the run's progress. Every sync reports, because
 * progress moves without the phase moving. Subagents never report.
 */

import { readFileSync, existsSync, mkdirSync, appendFileSync } from 'fs';
import { spawn } from 'child_process';
import { basename, join, type PlatformPath } from 'path';
import {
  parseFrontmatter,
  syncToWorkJson,
  readRegistry,
  bumpLastToolActivityBySlug,
  ARTIFACT_FILENAME,
  LEGACY_ARTIFACT_FILENAME,
} from './lib/isa-utils';
import { claimsProgressText } from '../LIFEOS/TOOLS/lib/IsaClaims';
import { setAscentTab } from './lib/tab-setter';
import { isaProgressLabel, reportHerdrMetadata } from './lib/herdr-tabs';
import { rexIsaProgress } from './lib/rex-status';
import { projectSessionIdentity } from './lib/session-identity';
import { deriveAscent, ascentTag } from '../LIFEOS/TOOLS/ascent';
import { isSubagentContext } from './lib/subagent';
import { lifeosPath } from './lib/paths'; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { nativePath } from './lib/portable-path';
import { hookDrawn } from './lib/function-hooks';
import { randomUUID } from 'crypto';
import { invariant, InvariantViolation } from '../LIFEOS/TOOLS/Invariant';

/**
 * `progress:` from the checkboxes, at write time (20261110-al-changes, criterion 13).
 * Deriving progress from the checked boxes keeps the registry, ascent state,
 * and terminal rows in sync when a box changes. The canonical IsaClaims parser used by
 * ISAGate and the Test Strategy gates reads every criterion section, so open criteria
 * in later sections still count. A [DROPPED] tombstone counts neither as done nor as open
 * (claimsProgress), so an ISA whose live criteria are all ticked reads N/N. When no
 * criterion parses the hand-kept value stands (a fraction) or reads 0/0; nothing is
 * derived from an empty parse. Pure, a few milliseconds on the largest ISA, and unable to throw: any
 * failure returns the hand-kept value, because the sync must never break on a
 * progress label.
 */
export function derivedProgress(content: string, handKept: unknown): string {
  const hand = typeof handKept === 'string' && /^\s*\d+\s*\/\s*\d+\s*$/.test(handKept) ? handKept.replace(/\s+/g, '') : '';
  try {
    return claimsProgressText(content) ?? (hand || '0/0');
  } catch {
    return hand || '0/0';
  }
}

/** Record that the hand-kept progress disagreed with the checkboxes (same sink syncToWorkJson uses). */
function logProgressDrift(slug: unknown, isaPath: string, hand: unknown, derived: string): void {
  try {
    const h = String(hand ?? '').replace(/\s+/g, '');
    if (!/^\d+\/\d+$/.test(h) || h === derived) return;
    mkdirSync(lifeosPath('MEMORY', 'OBSERVABILITY'), { recursive: true });
    appendFileSync(
      lifeosPath('MEMORY', 'OBSERVABILITY', 'isa-progress-mismatch.jsonl'),
      JSON.stringify({ ts: new Date().toISOString(), slug, isa: isaPath, frontmatter: h, body: derived, derived: true }) + '\n',
    );
  } catch { /* logging must never break the sync */ }
}

/** Sync an ISA write to work.json; returns the hook-fed phase strip when the derived state changed. */
export async function run(input: any, paths: PlatformPath = nativePath): Promise<string | null> {
  let strip: string | null = null;
  try { strip = await main(input, paths); } catch (err) { console.error('[ISASync]', err); }
  let echo: string | null = null;
  try { echo = await testStrategyEcho(input); } catch { /* the echo must never break sync */ }
  return [strip, echo].filter(Boolean).join('\n') || null;
}

const SAFE_CRITERION_ID = /^(?:ISC-)?[A-Z]{0,4}-?\d{1,6}(?:\.\d{1,6}){0,2}$/;
const DIAGNOSTICS = [
  ["unknown severity", "UNKNOWN_SEVERITY (unknown severity)"],
  ["unknown tier", "UNKNOWN_TIER (unknown execution tier)"],
  ["bad cadence", "INVALID_CADENCE (invalid cadence)"],
  ["unescaped pipe", "UNESCAPED_PIPE (escape a pipe inside a cell)"],
  ["too few columns", "MISSING_COLUMNS (too few columns)"],
  ["no ISC id", "MISSING_ID_OR_CHECK (criterion ID or check missing)"],
  ["probe deploys", "DEPLOY_IN_CHECK (check attempts a deploy)"],
  ["inference on the liveness lane", "MODEL_ON_LIVENESS (model check on the liveness lane)"],
  ["invalid glance pointer", "INVALID_GLANCE_POINTER (invalid glance pointer)"],
  ["unfailable bun -e", "UNFAILABLE_CHECK (check cannot report failure)"],
  ["eval ref", "INVALID_EVAL_REF (invalid eval reference)"],
  ["Evals block", "INVALID_EVAL_BLOCK (invalid Evals block)"],
  ["glance stage", "INVALID_GLANCE_STAGE (invalid glance stage)"],
  ['type "grep"', 'type "grep" (NONCANONICAL_TYPE)'],
  ["type ", "NONCANONICAL_TYPE (use a supported probe type)"],
] as const;

function strategyReason(reason: string): string {
  if (/^the \w[\w-]* row's tool cell .* is prose, not a command; the row is invalid/.test(reason)) {
    return "PROSE_TOOL_CELL (prose in tool cell)";
  }
  return DIAGNOSTICS.find(([prefix]) => reason.startsWith(prefix))?.[1] ?? "INVALID_STRATEGY (review the row)";
}

/**
 * After an ISA edit, report rows the Test Strategy parser dropped or interpreted differently so the author can
 * correct them in the same turn (Eval Intake and Close Gate ISC-7). Clean tables produce nothing.
 */
export async function testStrategyEcho(input: any): Promise<string | null> {
  const toolName = String(input?.tool_name || '');
  if (!['Edit', 'Write', 'MultiEdit'].includes(toolName)) return null;
  const filePath = String(input?.tool_input?.file_path || '');
  if (basename(filePath) !== ARTIFACT_FILENAME || !existsSync(filePath)) return null;
  const { parseTestStrategyText, orphanRows, splitRow } = await import('../LIFEOS/TOOLS/lib/IsaTestStrategy');
  const source = readFileSync(filePath, 'utf8');
  const { dropped, repaired = [], warnings: tableWarnings = [] } = parseTestStrategyText(source, filePath);
  // A row whose ISC cell names no criterion (`1–5`, `6`, `ISC-1, ISC-2`) parses clean and covers nothing (public issue #2473).
  const orphans = orphanRows(filePath);
  // A criterion or a Test Strategy table under a heading the parsers do not read (`## Feature: export`) is never counted
  // or run. ISAGate lists both as advisories at close; naming them here lets the author move them in the same turn
  // (public discussion #3110, @Phrozyn). Warnings only: the echo is context, never a refusal. Only the line and a fixed
  // reason are echoed, never the ISA's own heading text.
  const { parseIsaClaimsText } = await import('../LIFEOS/TOOLS/lib/IsaClaims');
  const unread = [
    ...parseIsaClaimsText(source).warnings.filter((w) => w.code === 'criterion-outside-read-section')
      .map((w) => ({ line: w.line, text: 'CRITERION_OUTSIDE_READ_SECTION (a criterion under a heading the criteria parser does not read, so it is never counted). Move it under ## Criteria, or a ### F<n> block under ## Features.' })),
    ...tableWarnings.map((w) => ({ line: w.line, text: 'TABLE_OUTSIDE_TEST_STRATEGY (Test Strategy rows under another heading, so they run nowhere). Move the rows under ## Test Strategy.' })),
  ].sort((a, b) => a.line - b.line);
  const rowProblems = dropped.length + repaired.length + orphans.length > 0;
  if (!rowProblems && !unread.length) return null;
  const MAX = 8;
  const sourceLines = source.split('\n').map((line) => line.trim());
  const heading = sourceLines.findIndex((line) => /^##\s+Test Strategy\s*$/i.test(line));
  const location = (line: number) => line >= 0 ? `${ARTIFACT_FILENAME}:${line + 1}` : ARTIFACT_FILENAME;
  const unreadLines = unread.slice(0, MAX).map((w) => `  ! ${location(w.line - 1)} — ${w.text}`);
  if (unread.length > MAX) unreadLines.push(`  … ${unread.length - MAX} more in sections the parsers do not read`);
  if (!rowProblems) return [`${unread.length} warning(s) in ${ARTIFACT_FILENAME}: content under a heading the ISA parsers do not read (nothing fails).`, ...unreadLines].join('\n');
  const lines = [`Test Strategy in ${location(heading)}: ${dropped.length} row(s) dropped (never run, never counted), ${repaired.length} read differently from how they are written${orphans.length ? `, ${orphans.length} name no criterion (they cover nothing)` : ''}.`];
  for (const d of dropped.slice(0, MAX)) {
    const line = sourceLines.indexOf(d.raw, Math.max(0, heading));
    const id = d.raw.startsWith('|') ? splitRow(d.raw)[0] ?? '' : '';
    lines.push(`  ✗ ${location(line >= 0 ? line : heading)}${SAFE_CRITERION_ID.test(id) ? ` ${id}` : ''} — ${strategyReason(d.reason)}`);
  }
  if (dropped.length > MAX) lines.push(`  … ${dropped.length - MAX} more dropped`);
  for (const r of repaired.slice(0, MAX)) {
    lines.push(`  ~ ${location(heading)} ${SAFE_CRITERION_ID.test(r.isc) ? r.isc : '(no id)'} — ${strategyReason(r.reason)}`);
  }
  if (repaired.length > MAX) lines.push(`  … ${repaired.length - MAX} more read differently`);
  for (const orphan of orphans.slice(0, MAX)) {
    const range = /^(\d{1,6})[–-](\d{1,6})$/.exec(orphan);
    const id = SAFE_CRITERION_ID.test(orphan) ? orphan : range ? `"${range[1]}–${range[2]}"` : '(no id)';
    lines.push(`  ✗ ${location(heading)} ${id} — ORPHAN_ROW (names no criterion). Write one exact criterion ID per row.`);
  }
  if (orphans.length > MAX) lines.push(`  … ${orphans.length - MAX} more name no criterion`);
  lines.push('Fix these rows in the ISA so the table says what actually runs.');
  if (unreadLines.length) lines.push(`${unread.length} warning(s): content under a heading the ISA parsers do not read (nothing fails).`, ...unreadLines);
  return lines.join('\n');
}

async function main(input: any, paths: PlatformPath): Promise<string | null> {
  const toolInput = input.tool_input || {};
  const toolName = (input.tool_name || '') as string;
  // Trigger for ISA.md (or legacy PRD.md) anywhere — the Algorithm sanctions
  // TWO ISA homes (`MEMORY/WORK/{slug}/ISA.md` for tasks, `<project>/ISA.md`
  // for persistent things), but this hook watched only the first, so every
  // project ISA was invisible to work.json and every run surface reading it
  // (public issue #1807, @mhaisham).
  // (The per-tool-call liveness heartbeat lives in EventLogger.hook.ts, which
  // fires on every PostToolUse — one home, 2026-07-15 consolidation.)
  const filePath = toolInput.file_path || '';
  const slashPath = filePath.split(paths.sep).join('/');
  const filename = slashPath.split('/').at(-1);
  if (filename !== ARTIFACT_FILENAME && filename !== LEGACY_ARTIFACT_FILENAME) return null;
  const slugMatch = slashPath.match(/MEMORY\/WORK\/([^/]+)\//);

  // v6.9.0: Read trigger — bump heartbeat on the slug, rebind UUID, debounced.
  // No file write-back, no rewind. Read alone never mutates the ISA.
  if (toolName === 'Read') {
    if (slugMatch) {
      bumpLastToolActivityBySlug(slugMatch[1], input.session_id);
      // public PR #2130, @pai-scaffolde: refresh the body hash on Read of an ISA
      const { refreshBodyHashBySlug } = await import('./lib/isa-utils');
      refreshBodyHashBySlug(slugMatch[1]);
    }
    return null;
  }

  // Use the actual file path that was just written/edited, not findLatestISA()
  // findLatestISA() scans all artifacts by mtime and can return the wrong file
  // when multiple sessions exist or when a file's mtime is bumped by git ops.
  const isaPath = filePath;
  if (!existsSync(isaPath)) return null;

  const content = readFileSync(isaPath, 'utf-8');
  const fm = parseFrontmatter(content);
  if (!fm) return null;

  // Use the directory name when frontmatter omits a slug. The work registry needs that key to show the ISA
  // on the board (Algorithm criterion 2).
  if (!fm.slug) {
    if (slashPath.includes('MEMORY/WORK/')) {
      if (slugMatch) fm.slug = slugMatch[1];
    } else {
      // Project ISA (<project>/ISA.md): the slug is the project directory name,
      // prefixed to avoid colliding with a same-named WORK slug
      // (public issue #1807, @mhaisham).
      const dirMatch = slashPath.match(/([^/]+)\/[^/]+$/);
      if (dirMatch) fm.slug = 'project-' + dirMatch[1].toLowerCase();
    }
  }

  // Progress is derived from the checkboxes here, once, so the registry row, the ascent
  // state, the herdr label and the Rex row all read one number (criterion 13).
  const handKeptProgress = fm.progress;
  fm.progress = derivedProgress(content, handKeptProgress);
  logProgressDrift(fm.slug, isaPath, handKeptProgress, fm.progress);

  // Check existing phase before sync to detect phase changes
  const newPhase = (fm.phase || '').toUpperCase();
  let oldPhase = '';
  if (fm.slug) {
    try {
      const registry = readRegistry();
      const existing = registry.sessions[fm.slug];
      if (existing) oldPhase = (existing.phase || '').toUpperCase();
    } catch { /* silent */ }
  }

  // Sync frontmatter + criteria to work.json (pass session_id for session name lookup)
  syncToWorkJson(fm, isaPath, content, input.session_id);

  // The row's sessionName (frontmatter task/title/H1) is the session's name
  // now. Push it into session-names.json + the tab label so the status line
  // and the kitty tab show the ISA's name, not the first prompt's (2026-09-11:
  // every ISA session's status line was stuck on its first-prompt name).
  if (input.session_id) {
    try { projectSessionIdentity(input.session_id, { source: 'ISASync' }); }
    catch (err) { console.error('[ISASync] projectSessionIdentity failed:', err); }
  }

  // Derive the run's state ONCE from what was just written — the same
  // deriveAscent() the board reads — and reuse it for the tab and the strip,
  // so the two cannot disagree by construction.
  const [doneStr, totalStr] = String(fm.progress || '0/0').split('/');
  const done = parseInt(doneStr, 10) || 0;
  const total = parseInt(totalStr, 10) || 0;
  const state = deriveAscent({
    phase: newPhase,
    tracked: true,
    active: true,
    done,
    total,
  });

  // Herdr's spaces rows render `$isa $phase $project`, and an unreported token
  // simply doesn't draw — so the sidebar only shows this run's progress if we
  // send it. Fires on EVERY sync, not only on a phase change: progress moving
  // 3/7 → 4/7 is the number the row exists to show. The phase comes off the one
  // ASCENT table through the state derived above, never a hand-listed name, so
  // the row and the board cannot disagree. No ttl: syncs are sporadic and an
  // expiring token would blank the row mid-run; the tokens die with the space.
  if (!isSubagentContext(input)) {
    try {
      reportHerdrMetadata('workspace', {
        // A bare `0/24` read as noise in the sidebar (2026-09-18); the unit says what is counted.
        // A finished run says so: `✓ 11/11` reads as a result, `11/11` as a count (2026-10-13).
        // Since 2026-10-15 a bar carries the share and the word goes: `▰▰▰▰▰▰▰▱ 133/144`.
        isa: isaProgressLabel(done, total),
        phase: ascentTag(state).label.toLowerCase(),
      });
    } catch (err) {
      console.error('[ISASync] herdr report failed:', err);
    }
    // Rex: the same bar as an extra status line under the session. No-op outside Rex.
    try { rexIsaProgress(done, total, typeof fm.name === 'string' ? fm.name : ''); } catch (err) { console.error('[ISASync] rex report failed:', err); }
  }

  // Repaint when the derived state changes. `deriveAscent` uses the shared phase
  // table for current and retired labels and supplies a fallback for unknown labels.
  // Completing every criterion can turn the run to 🪨 Cairn without a phase edit.
  // Each session records the last state painted to avoid redundant updates.
  const sid = String(input.session_id || '').replace(/[^\w-]/g, '');
  const paintedFile = sid ? lifeosPath('MEMORY', 'STATE', 'ascent-tab', `${sid}.txt`) : '';
  let painted = '';
  if (paintedFile && existsSync(paintedFile)) {
    try { painted = readFileSync(paintedFile, 'utf-8').trim(); } catch { /* unreadable = unpainted */ }
  }
  if (sid && (newPhase !== oldPhase || painted !== state)) {
    try {
      setAscentTab(state, input.session_id);
      const { mkdirSync, writeFileSync } = require('fs');
      mkdirSync(lifeosPath('MEMORY', 'STATE', 'ascent-tab'), { recursive: true });
      writeFileSync(paintedFile, state);
    } catch (err) {
      console.error('[ISASync] setAscentTab failed:', err);
    }
  }

  // v1.5.0: hook-fed phase strip (see header). Fires once per DERIVED-state
  // transition — not per phase change, so progress reaching n/n emits 🪨 Cairn
  // without a phase edit. Per-session dedupe file; subagents never emit (their
  // ISA edits would strip-spam their own contexts, which helps nobody).
  let stripDelta: string | null = null;
  // Pass the parsed payload: a fork's env is its parent's, only the stdin stamp
  // names it (public PR #1958, @theNetworkChuck).
  // When the LifeOSHooks plugin stamped this session it pins the strip as a
  // status line from the same derivation (HookBridge isa-state); no echo block.
  if (input.session_id && fm.slug && !isSubagentContext(input) && !hookDrawn(input.session_id)) {
    try {
      const stripDir = lifeosPath('MEMORY', 'STATE', 'ascent-strip');
      const stripFile = join(stripDir, `${String(input.session_id).replace(/[^\w-]/g, '')}.json`);
      let prev: { slug?: string; state?: string } = {};
      if (existsSync(stripFile)) {
        try { prev = JSON.parse(readFileSync(stripFile, 'utf-8')); } catch { /* corrupt = no prior */ }
      }
      if (prev.slug !== fm.slug || prev.state !== state) {
        const { mkdirSync, writeFileSync } = require('fs');
        mkdirSync(stripDir, { recursive: true });
        writeFileSync(stripFile, JSON.stringify({ slug: fm.slug, state, at: new Date().toISOString() }));
        const tag = ascentTag(state);
        stripDelta = [
          '<lifeos-ascent-delta>',
          "The run's derived ascent state changed (computed by ISASync through the same deriveAscent() every dashboard surface reads). Lead the next visible status note with this phase strip VERBATIM, exactly once. Never compute a strip yourself:",
          `════ LifeOS | Algorithm | ${tag.icon} ${tag.label} ════`,
          '</lifeos-ascent-delta>',
        ].join('\n');
      }
    } catch { /* the strip is decoration — it must never break sync */ }
  }

  // ─────────── HTML Mirror trigger 1 (v6.5.0 ISA HTML Mirror) ───────────
  // Render on transition to `complete` to avoid rebuilding HTML for intermediate phase changes.
  if (newPhase === 'COMPLETE' && oldPhase !== 'COMPLETE' && fm.slug) queueCompletionRender(isaPath, input.session_id);

  // ─────────── HTML Mirror trigger 2 — session state tracking ───────────
  // Record this edit so ISARenderOnStop.hook.ts can decide whether to render
  // at end-of-turn. The Stop hook gates on ISA.html already existing, so
  // pre-completion edits never trigger renders even though they show up here.
  if (input.session_id) {
    const queued = queueRenderEdit(input.session_id, isaPath);
    if (!queued.ok && queued.reason !== 'bad-session-id') console.error(`[ISASync] render queue not written: ${queued.reason}`);
  }

  return stripDelta;
}

/**
 * Start ISARender detached for an ISA that just completed, and log the spawn as queued, never as
 * rendered: ISARender writes its own ok/failed row (public issue #2865, @drpaulobernardy).
 */
export function queueCompletionRender(
  isaPath: string,
  sessionId: unknown,
  isaRender = lifeosPath('TOOLS', 'ISARender.ts'),
  logDir = lifeosPath('MEMORY', 'OBSERVABILITY'),
): void {
  const queued: string[] = [];
  const skipped: string[] = [];
  try {
    const proc = spawn('bun', [isaRender, isaPath], {
      detached: true,
      stdio: 'ignore',
    });
    proc.unref();
    queued.push(isaPath);
  } catch (err) {
    console.error('[ISASync] ISARender spawn failed:', err);
    skipped.push(`${isaPath}:spawn-failed`);
  }
  try {
    mkdirSync(logDir, { recursive: true });
    appendFileSync(join(logDir, 'isa-render.jsonl'),
      JSON.stringify({ ts: new Date().toISOString(), session_id: sessionId, source: 'ISASync', queued, skipped }) + '\n');
  } catch { /* observability is best-effort */ }
}

/** Same token shape ISARenderOnStop.claimQueue accepts; anything else never becomes a path. */
const RENDER_QUEUE_SESSION_RE = /^[A-Za-z0-9_-]{1,128}$/;

export type RenderQueueResult = { ok: true; file: string } | { ok: false; reason: string };

/**
 * Record an ISA edit in this session's render queue (read by ISARenderOnStop).
 * The session id must be a plain token, the queue directory must resolve to
 * itself under the real STATE directory (no symlinked hop out), an existing
 * queue file must be a regular file inside it, and the write lands through an
 * exclusive temp file plus an atomic rename, so a planted symlink is replaced
 * rather than followed.
 */
export function queueRenderEdit(
  sessionId: unknown,
  isaPath: string,
  stateDir: string = lifeosPath('MEMORY', 'STATE', 'isa-render-debounce'),
): RenderQueueResult {
  if (typeof sessionId !== 'string' || !RENDER_QUEUE_SESSION_RE.test(sessionId)) return { ok: false, reason: 'bad-session-id' };
  const { mkdirSync, writeFileSync, renameSync, realpathSync, lstatSync, unlinkSync } = require('fs') as typeof import('fs');
  const { dirname, basename, sep } = require('path') as typeof import('path');
  try {
    mkdirSync(stateDir, { recursive: true });
    const realParent = realpathSync(dirname(stateDir));
    const realDir = realpathSync(stateDir);
    if (realDir !== join(realParent, basename(stateDir))) return { ok: false, reason: 'state-dir-escapes' };
    const stateFile = join(realDir, `${sessionId}.json`);
    invariant(dirname(stateFile) === realDir && !stateFile.slice(realDir.length + 1).includes(sep), 'render queue file must sit directly in the real state dir');
    let edited: string[] = [];
    let st: import('fs').Stats | null = null;
    try { st = lstatSync(stateFile); } catch (e: any) { if (e?.code !== 'ENOENT') throw e; }
    if (st) {
      if (!st.isFile()) return { ok: false, reason: 'queue-file-not-regular' };
      try {
        const prior = JSON.parse(readFileSync(stateFile, 'utf-8')).edited_isas;
        if (Array.isArray(prior)) edited = prior.filter((e: unknown): e is string => typeof e === 'string');
      } catch (e) {
        // public issue #2706, @drpaulobernardy: an unreadable queue is moved aside, not silently dropped, so the
        // pending renders it held can be recovered. One stderr line, then start a fresh queue.
        const aside = `${stateFile}.corrupt-${Date.now()}`;
        try { renameSync(stateFile, aside); } catch { /* the atomic rename below replaces it anyway */ }
        console.error(`[ISASync] render queue unparseable (${(e as Error)?.message || 'error'}); moved aside to ${aside}`);
      }
    }
    if (!edited.includes(isaPath)) edited.push(isaPath);
    const tmp = join(realDir, `.${sessionId}.${process.pid}.${randomUUID()}.tmp`);
    writeFileSync(tmp, JSON.stringify({ session_id: sessionId, edited_isas: edited, updated: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
    try { renameSync(tmp, stateFile); } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
    return { ok: true, file: stateFile };
  } catch (err) {
    if (err instanceof InvariantViolation) throw err;
    return { ok: false, reason: `io:${(err as NodeJS.ErrnoException)?.code || 'error'}` };
  }
}

if (import.meta.main) {
  let input: any = null;
  try { input = JSON.parse(readFileSync(0, 'utf-8')); } catch { process.exit(0); }
  const additionalContext = await run(input);
  if (additionalContext) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }));
  process.exit(0);
}
