#!/usr/bin/env bun
/**
 * @version 1.0.1.9
 * WorkReconcile.ts — heal work.json drift against ISA frontmatter.
 *
 * WHY: ISASync only fires on Write/Edit tool events against the ISA path.
 * Any ISA change that bypasses that trigger (Bash sed, git operations,
 * another machine or a missed hook) can leave the work board out of sync with the ISA.
 *
 * WHAT: for every registry row backed by an ISA file, if the file's mtime
 * moved since the last sweep, re-read frontmatter + criteria and reconcile
 * the row's phase / progress / iteration / criteria / sessionName. ISA
 * frontmatter is the state of record (PREFERENCES § Context sources: "ISA
 * frontmatter says open or closed") — on drift, the ISA wins.
 *
 * Deliberately NARROW: never touches bodyHash (Resume-After-Complete stays
 * ISASync's job), never writes back to ISA files, never deletes rows
 * (syncToWorkJson's cleanup owns aging).
 *
 * Cost: one stat() per ISA-backed row (≤50), file reads only on mtime change.
 * Debounced to one sweep per DEBOUNCE_MS unless --force.
 *
 * Invoked: detached from EventLogger.hook.ts on PostToolUse (debounced),
 * or manually: bun ~/.claude/LIFEOS/TOOLS/WorkReconcile.ts [--force]
 */

import { readFileSync, statSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, isAbsolute, join } from 'path';
import {
  parseFrontmatter,
  parseCriteriaList,
  readRegistry,
  writeRegistry,
  applyAscent,
} from '../../hooks/lib/isa-utils';
import { lifeosPath, liveTreePath } from "./Paths";
import { claimsProgressText } from "./lib/IsaClaims";
import { projectSessionIdentity } from "../../hooks/lib/session-identity";

const STATE_PATH = lifeosPath('MEMORY', 'STATE', 'work-reconcile.json');

/**
 * The row's progress: counted from the ISA's checkboxes through IsaClaims, the canonical claims parse ISASync's
 * derivedProgress uses, so this reconcile and the hook write one number. A hand-kept frontmatter fraction drifts
 * when someone ticks a box without updating it. When no criteria parse, use the frontmatter fraction
 * if one exists.
 */
export function reconciledProgress(content: string, fmProgress: unknown, criteria: Array<{ status?: string }>): string {
  try {
    const counted = claimsProgressText(content);
    if (counted !== null) return counted;
  } catch { /* fall through to the hand-kept value */ }
  if (/^\d+\s*\/\s*\d+$/.test(String(fmProgress || ''))) return String(fmProgress).replace(/\s+/g, '');
  return `${criteria.filter((c) => c.status === 'completed').length}/${criteria.length}`;
}
const DEBOUNCE_MS = 60_000;

interface ReconcileState {
  checkedAt?: string;
  /** slug → ISA file mtimeMs at last reconcile */
  isas: Record<string, number>;
}

function loadState(): ReconcileState {
  try {
    const s = JSON.parse(readFileSync(STATE_PATH, 'utf-8'));
    return s && typeof s === 'object' ? { isas: {}, ...s } : { isas: {} };
  } catch {
    return { isas: {} };
  }
}

function firstH1(content: string): string {
  const m = content.match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : '';
}

function main() {
  const force = process.argv.includes('--force');
  const state = loadState();

  if (!force && state.checkedAt) {
    const age = Date.now() - new Date(state.checkedAt).getTime();
    if (age >= 0 && age < DEBOUNCE_MS) return;
  }

  const registry = readRegistry();
  const projectAfterWrite = new Set<string>();
  const lifeosDir = lifeosPath();
  let drifted = 0;
  const fixes: string[] = [];

  for (const [slug, session] of Object.entries(registry.sessions) as [string, any][]) {
    if (!session || typeof session.isa !== 'string' || !session.isa) continue;
    // Rows written before the relative-path fix may hold an absolute worktree path; map it to its
    // live twin (public issue #2396, @jacobo-ortiz).
    const isaPath = isAbsolute(session.isa) ? liveTreePath(session.isa) : join(lifeosDir, session.isa);

    let mtimeMs: number;
    try {
      mtimeMs = statSync(isaPath).mtimeMs;
    } catch {
      continue; // ISA gone — the sync cleanup owns aging rows out
    }
    const changes: string[] = [];

    // ROW-INTERNAL consistency first, and deliberately NOT gated on the ISA's
    // mtime: the `ascent` blob is derived from the row's own phase + progress,
    // so a blob that was wrong when some other writer stamped it must heal even
    // though the ISA file never moved. Costs one string split, no file IO.
    // (2026-07-30: the mtime memo made even `--force` a no-op for that case.)
    if (applyAscent(session)) changes.push(`ascent→${session.ascent.key}`);

    // Everything below re-reads the ISA — skip when the file hasn't moved.
    // --force re-reads every ISA, so a row made stale by an older rule heals without its file changing.
    if (!force && state.isas[slug] === mtimeMs) {
      if (changes.length > 0) {
        session.updatedAt = new Date().toISOString();
        drifted++;
        fixes.push(`${slug}: ${changes.join(', ')}`);
      }
      continue;
    }
    state.isas[slug] = mtimeMs;

    let content: string;
    try {
      content = readFileSync(isaPath, 'utf-8');
    } catch {
      continue;
    }
    const fm = parseFrontmatter(content);
    if (!fm) continue;

    // Phase — ISA frontmatter is authoritative.
    const fmPhase = (fm.phase || '').toLowerCase();
    if (fmPhase && fmPhase !== (session.phase || '').toLowerCase()) {
      changes.push(`phase ${session.phase}→${fmPhase}`);
      session.phase = fmPhase;
    }

    // Criteria — re-parse so criterion cards sit in the right kanban column.
    // Preserve createdInPhase from the existing row (same rule as syncToWorkJson).
    const fresh = parseCriteriaList(content);
    if (fresh.length > 0) {
      const prevById = new Map<string, any>(
        (session.criteria || []).map((c: any) => [c.id, c]),
      );
      const merged = fresh.map((c) => ({
        ...c,
        createdInPhase:
          prevById.get(c.id)?.createdInPhase || (session.phase || 'observe').toUpperCase(),
        category: c.category || prevById.get(c.id)?.category,
      }));
      if (JSON.stringify(merged) !== JSON.stringify(session.criteria || [])) {
        changes.push('criteria');
        session.criteria = merged;
      }
    }

    // Progress — counted from the checkboxes (reconciledProgress), never the hand-kept fraction.
    const progressValue = reconciledProgress(content, fm.progress, session.criteria || []);
    if (progressValue !== session.progress) {
      changes.push(`progress ${session.progress}→${progressValue}`);
      session.progress = progressValue;
    }

    // Iteration.
    const fmIter = parseInt(fm.iteration || fm.revision || '', 10);
    if (!Number.isNaN(fmIter) && fmIter !== session.iteration) {
      changes.push(`iteration ${session.iteration ?? 1}→${fmIter}`);
      session.iteration = fmIter;
    }

    // Title — rows with no name and no task render as slugs (or worse, leak
    // the intent snippet). The ISA's H1 is the human title.
    if (!session.sessionName && !session.task) {
      const h1 = firstH1(content);
      if (h1) {
        changes.push('sessionName←H1');
        session.sessionName = h1;
        projectAfterWrite.add(session.sessionUUID ?? '');
      }
    }

    // Re-derive: this pass may have just moved phase and/or progress, which the
    // blob is computed from. Idempotent with the pre-gate call above — that one
    // heals a stale blob on an unchanged ISA, this one keeps the row honest
    // when frontmatter changes. The status line reads the stored ascent while
    // the Pulse board derives it directly.
    if (applyAscent(session)) changes.push(`ascent→${session.ascent.key}`);

    if (changes.length > 0) {
      session.updatedAt = new Date().toISOString();
      drifted++;
      fixes.push(`${slug}: ${changes.join(', ')}`);
    }
  }

  if (drifted > 0) writeRegistry(registry, 'WorkReconcile');
  // A row that just got its name needs that name on the status line and tab too.
  for (const uuid of projectAfterWrite) if (uuid) { try { projectSessionIdentity(uuid, { source: 'WorkReconcile' }); } catch { /* best-effort */ } }

  state.checkedAt = new Date().toISOString();
  try {
    mkdirSync(dirname(STATE_PATH), { recursive: true });
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  } catch {}

  if (drifted > 0 || force) {
    console.log(
      `[WorkReconcile] ${drifted} row(s) reconciled${fixes.length ? ':\n  ' + fixes.join('\n  ') : ''}`,
    );
  }
}

// Run only as a script (EventLogger spawns it), so importing reconciledProgress never reconciles the live registry.
if (import.meta.main) main();
