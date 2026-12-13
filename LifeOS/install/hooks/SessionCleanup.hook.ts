// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * @version 1.0.8.7
 * SessionCleanup.hook.ts - Mark Work Complete and Clear State (SessionEnd step)
 *
 * PURPOSE:
 * Finalizes a Claude Code session by marking the current work directory as
 * COMPLETED, clearing session state, resetting Kitty tab, and cleaning up
 * session name entries.
 *
 * TRIGGER: SessionEnd — a step of SessionEndMaintenance.hook.ts, which imports
 * run() (as cleanupSession) and runs it second. This file is a module, not a registered
 * hook (2026-11-09, FUNCTIONHOOKS ISA ISC-240).
 *
 * INPUT:
 * - sessionId: the SessionEnd payload's session_id (undefined when absent)
 * - Files: MEMORY/STATE/work.json (canonical session registry)
 *
 * OUTPUT:
 * - stderr: Status messages
 *
 * SIDE EFFECTS:
 * - Updates: MEMORY/WORK/<slug>/ISA.md (or legacy PRD.md) or META.yaml (status: COMPLETED)
 * - Closes the work.json rows owned by this session UUID (phase=complete; the row of
 *   an ISA that still has open criteria keeps its phase)
 * - Resets: the terminal tab title and color to defaults
 * - Cleans: session-names.json entry, the tab label, the kitty env file
 * - Ends the live-session entry: removed for /exit, /logout or /clear, otherwise kept restorable
 *   with endedAt and endReason until it is pruned (public issue #3237)
 *
 * ORDER:
 * - Runs after WorkCompletionLearning's step (learning capture reads the state this clears).
 *
 * PERFORMANCE: <50ms (registry read/write, two small JSON files, one tab paint)
 */

import { writeFileSync, existsSync, readFileSync, realpathSync, openSync, fstatSync, readSync, closeSync, constants as fsc } from 'fs';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'path';
import { getISOTimestamp } from './lib/time';
import { setTabState, cleanupKittySession, clearSessionLabel } from './lib/tab-setter';
import { readRegistry, writeRegistry, findArtifactPath, findActiveSessionByUUID, applyAscent, countCriteria, isSafeSlug } from './lib/isa-utils';
import { PHASE_TO_ASCENT } from '../LIFEOS/TOOLS/ascent';
import { invariant, InvariantViolation } from '../LIFEOS/TOOLS/Invariant';
import { claimsProgress, parseIsaClaimsText } from '../LIFEOS/TOOLS/lib/IsaClaims';
import { endSession, pruneSessions } from '../LIFEOS/TOOLS/LiveSessions';
import { getLifeosDir, getClaudeDir } from "./lib/paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


const BASE_DIR = getLifeosDir();
const MEMORY_DIR = join(BASE_DIR, 'MEMORY');
const STATE_DIR = join(MEMORY_DIR, 'STATE');
const WORK_DIR = join(MEMORY_DIR, 'WORK');

/** Real path of `p`, or of its nearest existing ancestor with the rest re-joined; lexical when nothing resolves. */
function realOrResolved(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(realOrResolved(parent), basename(abs));
  }
}

/**
 * Whether a work.json row tracks a project ISA: its `isa` names a file outside every MEMORY/WORK tree (for
 * example `USER/WORK/<project>/ISA.md`). A project ISA outlives the sessions that work on it, so a session end
 * leaves that row's phase as it is. A relative `isa` resolves against the LIFEOS dir, the base isa-utils writes
 * it relative to; both the lexical and the symlink-resolved paths are compared, so a WORK tree reached through
 * a symlink still counts as WORK. Rows with no `isa` are session rows. public issue #2632, @drpaulobernardy
 */
export function isProjectIsaRow(
  session: { isa?: unknown } | null | undefined,
  baseDir: string = BASE_DIR,
  workDirs: string[] = [WORK_DIR, join(getClaudeDir(), 'MEMORY', 'WORK')],
): boolean {
  const isa = typeof session?.isa === 'string' ? session.isa.trim() : '';
  if (!isa) return false;
  const abs = isAbsolute(isa) ? resolve(isa) : resolve(baseDir, isa);
  const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);
  const real = realOrResolved(abs);
  return !workDirs.some((w) => inside(abs, resolve(w)) || inside(real, realOrResolved(w)));
}

/**
 * The criteria counts a session end decides on, the same expressions closeIsaOnSessionEnd has always used. Pure.
 * `open` is the larger of the shared count's and countCriteria's open criteria. public issue #2969
 */
export function sessionEndCounts(isaContent: string): { open: number; checked: number; total: number } {
  const legacy = countCriteria(isaContent);
  const claims = parseIsaClaimsText(isaContent).claims;
  const shared = claims.length > 0 ? claimsProgress(claims) : { done: legacy.checked, total: legacy.total };
  // Closing is the one irreversible step here: any open criterion either count sees keeps the ISA open.
  return { open: Math.max(shared.total - shared.done, legacy.total - legacy.checked), checked: shared.done, total: shared.total };
}

const ISA_READ_CAP_BYTES = 1024 * 1024; // Bound the bytes inspected per ISA during session cleanup.
const ARTIFACT_NAMES = new Set(['ISA.md', 'PRD.md']);

/**
 * The real path of the WORK ISA a work.json row names in its own `isa` field; null on any doubt. The `isa` field is
 * realpath-resolved, must be named ISA.md or PRD.md and sit strictly inside a real WORK root. A root whose real path
 * is the filesystem root contributes nothing: as a prefix it would admit every ISA.md on disk. public issue #2969
 */
export function workIsaRealPath(
  session: { isa?: unknown } | null | undefined,
  baseDir: string = BASE_DIR,
  workDirs: string[] = [WORK_DIR, join(getClaudeDir(), 'MEMORY', 'WORK')],
): string | null {
  try {
    const isa = typeof session?.isa === 'string' ? session.isa.trim() : '';
    if (!isa || isa.includes('\0')) return null;
    const real = realpathSync(isAbsolute(isa) ? resolve(isa) : resolve(baseDir, isa)); // throws when absent → null
    if (!ARTIFACT_NAMES.has(basename(real))) return null;
    const roots = workDirs.flatMap((w) => { try { return [realpathSync(w)]; } catch { return []; } });
    // A realpath carries no trailing separator except the filesystem root, which is rejected here (#2969).
    if (!roots.some((r) => r !== parse(r).root && real.startsWith(r + sep))) return null;
    return real;
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    return null;
  }
}

/**
 * Open criteria in the WORK ISA a non-active work.json row names in its own `isa` field; null on any doubt, and the
 * caller then closes the row as before. The path never comes from the slug: it is workIsaRealPath's, opened read-only,
 * non-blocking and without following a symlink, then must fstat as a regular file no larger than `cap`. public issue #2969
 */
export function openCriteriaForRow(
  session: { isa?: unknown } | null | undefined,
  baseDir: string = BASE_DIR,
  workDirs: string[] = [WORK_DIR, join(getClaudeDir(), 'MEMORY', 'WORK')],
  cap: number = ISA_READ_CAP_BYTES,
): number | null {
  let fd: number | undefined;
  try {
    const real = workIsaRealPath(session, baseDir, workDirs);
    if (real === null) return null;
    // O_NOFOLLOW guards only the last path component: a parent directory swapped for a symlink between the realpath
    // above and this open is not caught. That needs write access as the same user and can only change a yes/no
    // answer about open criteria. public issue #2969
    fd = openSync(real, fsc.O_RDONLY | (fsc.O_NONBLOCK ?? 0) | (fsc.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > cap) return null;
    const buf = Buffer.alloc(cap + 1);
    let n = 0;
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, n);
      if (got <= 0) break;
      n += got;
    }
    if (n > cap) return null;
    return sessionEndCounts(buf.toString('utf8', 0, n)).open;
  } catch (e) {
    if (e instanceof InvariantViolation) throw e; // an impossible state fails loud, never folds into "close as before"
    return null;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
  }
}

const OTHER_ROW_READ_BUDGET_MS = 300;

/** Time one session end may spend reading other rows' ISAs. The step is synchronous, so its caller's budget cannot cut it. #2969 */
export interface OtherRowReadBudget { limitMs: number; spentMs: number; now: () => number }

export function newOtherRowReadBudget(limitMs: number = OTHER_ROW_READ_BUDGET_MS, now: () => number = () => performance.now()): OtherRowReadBudget {
  return { limitMs, spentMs: 0, now };
}

/** Reads the open criteria of the ISA a row names; openCriteriaForRow in production. #2969 */
export type OtherRowRead = (session: { isa?: unknown } | null | undefined) => number | null;

/**
 * Whether a non-active row of the ending session keeps its phase because the ISA it names still has open criteria.
 * Once the budget is spent it answers false without reading, so the remaining rows close exactly as before. #2969
 */
export function otherRowStaysOpen(
  session: { isa?: unknown } | null | undefined,
  budget: OtherRowReadBudget,
  read: OtherRowRead = (s) => openCriteriaForRow(s),
): boolean {
  if (budget.spentMs >= budget.limitMs) return false;
  const started = budget.now();
  try {
    const open = read(session);
    return open !== null && open > 0;
  } finally {
    budget.spentMs += Math.max(0, budget.now() - started);
  }
}

/**
 * The ISA frontmatter a session end leaves behind. Pure.
 *
 * A session ending is not a criterion closing (leaf criteria, #1938; public PR #1978
 * / issue #1977, @bnkath2o). With open criteria the ISA keeps whatever phase it
 * declared (learn, observe, build, climbing…). Only a bare-fraction `progress:`
 * is refreshed. Annotations and values like `progress: true` stay as written. Only a fully-closed ISA (or one
 * with no criteria at all — unchanged behavior) reads complete.
 *
 * The count is the shared one (IsaClaims claimsProgress), every criteria section included: countCriteria
 * read only the first section, so the Router ISA read 57/57 and would close while 289/298 held (2026-11-17).
 * An ISA whose criteria carry no ids (`- [ ] a`, which IsaClaims does not read) falls back to countCriteria,
 * and an ISA reads complete only when neither count sees an open criterion.
 *
 * Returns `phase: 'complete'` when the ISA closed, `null` when it stays open.
 */
export function closeIsaOnSessionEnd(isaContent: string, nowIso: string): { content: string; phase: 'complete' | null; open: number; checked: number; total: number } {
  const { open, checked, total } = sessionEndCounts(isaContent);
  let content = isaContent.replace(/^updated:.*$/m, `updated: ${nowIso}`);
  if (open > 0) {
    // progress must not go stale while the ISA stays open
    content = content.replace(/^progress:\s*"?\d+\/\d+"?\s*$/m, `progress: ${checked}/${total}`);
    return { content, phase: null, open, checked, total };
  }
  const phase = 'complete';
  invariant(phase in PHASE_TO_ASCENT, `SessionCleanup derived an unknown phase "${phase}"`);
  content = content.replace(/^phase:.*$/m, `phase: ${phase}`);
  // status: COMPLETED / completed_at are legacy compat for old artifacts.
  content = content.replace(/^status: ACTIVE$/m, 'status: COMPLETED');
  content = content.replace(/^completed_at: null$/m, `completed_at: "${nowIso}"`);
  return { content, phase, open, checked, total };
}

/**
 * Mark active work as completed.
 *
 * Active work is resolved by sessionUUID against MEMORY/STATE/work.json
 * (the canonical session registry). Updates the ISA frontmatter
 * (or legacy META.yaml) for the resolved slug, then marks every work.json
 * row owned by this UUID as phase=complete so dashboards close the row.
 */
function clearSessionWork(sessionId?: string): void {
  try {
    // Resolve the active session row for this hook UUID. If none, there is
    // nothing to mark — most native sessions hit this path on harness exit.
    const active = sessionId ? findActiveSessionByUUID(sessionId) : null;
    // Phase the registry rows should carry — derived from the ISA when one
    // exists, `complete` for native/placeholder rows with nothing to keep open.
    let sessionPhase: 'complete' | null = 'complete';

    if (active && isSafeSlug(active.slug)) {
      const slug = active.slug;
      const workPath = join(WORK_DIR, slug);
      const isaPath = findArtifactPath(slug);
      const metaPath = join(workPath, 'META.yaml');
      let marked = false;
      // Phase the ISA closed to — `complete`, or null when open criteria keep it
      // open (see closeIsaOnSessionEnd). Null means the work.json row for this
      // ISA keeps its existing phase too.
      let phase: 'complete' | null = 'complete';

      // Primary: update the ISA frontmatter.
      // findArtifactPath prefers ISA.md and falls back to legacy PRD.md.
      if (isaPath && existsSync(isaPath)) {
        const closed = closeIsaOnSessionEnd(readFileSync(isaPath, 'utf-8'), getISOTimestamp());
        phase = closed.phase;
        if (closed.open > 0) {
          console.error(`[SessionCleanup] ${slug}: phase left as declared — ${closed.open} criteria still open. A session ending does not close criteria.`);
        }
        writeFileSync(isaPath, closed.content, 'utf-8');
        marked = true;
      }

      // Legacy fallback: update META.yaml if it exists
      if (existsSync(metaPath)) {
        let metaContent = readFileSync(metaPath, 'utf-8');
        metaContent = metaContent.replace(/^status: "ACTIVE"$/m, 'status: "COMPLETED"');
        metaContent = metaContent.replace(/^completed_at: null$/m, `completed_at: "${getISOTimestamp()}"`);
        writeFileSync(metaPath, metaContent, 'utf-8');
        marked = true;
      }

      if (marked && phase === 'complete') {
        console.error(`[SessionCleanup] Marked work directory as COMPLETED: ${slug}`);
      }
      sessionPhase = phase;
    } else if (sessionId) {
      console.error(`[SessionCleanup] No active work session for sessionId=${sessionId}`);
    } else {
      console.error('[SessionCleanup] No session_id from hook input — nothing to mark');
    }

    // Close every work.json entry owned by this session UUID. Without this,
    // native tabs and interrupted algorithms linger as "live" on the agents
    // dashboard until their stale window elapses. An ISA with open criteria keeps
    // its row exactly as it is (phase untouched, not `complete`) so the ISA and
    // the row agree — otherwise applyAscent derives "done" from the row while
    // the ISA still reads open. public PR #1978 / issue #1977, @bnkath2o
    if (sessionId) {
      try {
        const registry = readRegistry();
        // Write work.json updatedAt in UTC so readers can sort it as a string
        // alongside timestamps from the other writers.
        const ts = new Date().toISOString();
        let touched = 0;
        let kept = 0;
        const readBudget = newOtherRowReadBudget();
        for (const [slug, session] of Object.entries(registry.sessions) as [string, any][]) {
          if (session.sessionUUID !== sessionId) continue;
          if (session.phase === 'complete') continue;
          // A project ISA row keeps its phase: the project outlives this session (#2632, @drpaulobernardy).
          if (isProjectIsaRow(session)) continue;
          // The active ISA row closes only when the ISA did (null = the ISA stayed
          // open, so its row keeps its existing phase). Any other row owned by this
          // UUID closes as before unless the WORK ISA its own `isa` field names still
          // has open criteria (native/starting placeholders name none).
          const isActiveRow = !!active && slug === active.slug;
          const rowPhase = isActiveRow ? sessionPhase : 'complete';
          if (rowPhase === null || session.phase === rowPhase) continue;
          // Another ISA row of this session whose ISA still has open criteria keeps its phase, like the active row (public issue #2969).
          if (!isActiveRow && otherRowStaysOpen(session, readBudget)) { kept++; continue; }
          session.phase = rowPhase;
          // Recompute ascent with the new phase so the board and status line
          // show that the row closed.
          applyAscent(session);
          session.updatedAt = ts;
          touched++;
        }
        if (touched > 0) {
          writeRegistry(registry);
          console.error(`[SessionCleanup] Updated ${touched} work.json session(s) for UUID ${sessionId} (ISA row phase: ${sessionPhase ?? 'kept'}, ${kept} other open-ISA row(s) kept)`);
        }
      } catch (e) {
        console.error(`[SessionCleanup] Failed to mark work.json sessions complete: ${e}`);
      }
    }

    // Clean session-names.json entry to prevent IDLE ghost on activity page
    if (sessionId) {
      const snPath = join(STATE_DIR, 'session-names.json');
      try {
        if (existsSync(snPath)) {
          const names = JSON.parse(readFileSync(snPath, 'utf-8'));
          if (names[sessionId]) {
            delete names[sessionId];
            writeFileSync(snPath, JSON.stringify(names, null, 2), 'utf-8');
            console.error(`[SessionCleanup] Removed session ${sessionId} from session-names.json`);
          }
        }
      } catch (e) {
        console.error(`[SessionCleanup] Failed to clean session-names.json: ${e}`);
      }
      // Same for the tab label the namer authored — it dies with the session.
      try { clearSessionLabel(sessionId); } catch { /* silent */ }
    }
  } catch (error) {
    console.error(`[SessionCleanup] Error clearing session work: ${error}`);
  }
}

/**
 * The SessionEnd step: close the session's work (ISA frontmatter, work.json rows,
 * session-names and tab label entries), reset the terminal tab, and drop the
 * per-session kitty env file. The live-session entry is removed only when `reason` is a
 * deliberate end (/exit, /logout, /clear); a closed tab or a reboot keeps it restorable
 * (public issue #3237). SessionEndMaintenance.hook.ts runs it right after
 * WorkCompletionLearning's step. The tab reset, kitty cleanup and registry end are each
 * best effort; anything else unexpected throws to the caller, which isolates the step.
 */
export function run(sessionId: string | undefined, reason?: string): void {
  // Mark work as complete and clear state (clearSessionWork catches its own errors)
  clearSessionWork(sessionId);

  // Reset Kitty tab to neutral styling — no lingering colored backgrounds
  try {
    setTabState({ title: '', state: 'idle', sessionId });
    console.error('[SessionCleanup] Tab reset to default styling');
  } catch {
    console.error('[SessionCleanup] Tab reset failed (non-critical)');
  }

  // Clean up per-session kitty env file (prevents unbounded file accumulation)
  if (sessionId) {
    cleanupKittySession(sessionId);
    try {
      const ended = endSession(sessionId, reason);
      console.error(`[SessionCleanup] live-session entry ${ended} (end reason: ${reason ?? 'none'})`);
    } catch (err) { console.error(`⚠️ live-sessions end failed: ${err}`); }
    // Running-work watch M5: dead sessions past their restore window leave the registry, so every reader sees the living.
    try { pruneSessions(); } catch (err) { console.error(`⚠️ live-sessions prune failed: ${err}`); }
    console.error(`[SessionCleanup] Cleaned up kitty session: ${sessionId}`);
  }

  console.error('[SessionCleanup] Session ended, work marked complete');
}
