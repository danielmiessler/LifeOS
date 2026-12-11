// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * @version 1.0.6.2
 * WorkCompletionLearning.hook.ts - Extract Learnings from Completed Work (SessionEnd step)
 *
 * PURPOSE:
 * Bridges the WORK/ system to the LEARNING/ system. When a session ends having
 * closed at least one criterion of its ISA, this step writes a learning file
 * (title, duration, criteria closed, phase at close) for future reference.
 *
 * TRIGGER: SessionEnd — a step of SessionEndMaintenance.hook.ts, which imports
 * run() (as captureWorkLearning) and runs it first. This file is a module, not a registered
 * hook (2026-11-09, FUNCTIONHOOKS ISA ISC-240).
 *
 * INPUT:
 * - sessionId: the SessionEnd payload's session_id (undefined when absent)
 * - Files: MEMORY/STATE/work.json (canonical session registry), MEMORY/WORK/<slug>/ISA.md (or legacy PRD.md / META.yaml)
 *
 * OUTPUT:
 * - stderr: Status messages
 *
 * SIDE EFFECTS:
 * - Creates: MEMORY/LEARNING/<category>/<YYYY-MM>/<start-date>_<session-hash>_work_<slug>.md
 *
 * ORDER:
 * - Runs before SessionCleanup's step, which closes the session's work.json rows.
 *
 * SIGNIFICANT WORK CRITERIA:
 * A learning is captured only when the ISA's criteria section (or legacy ISC.json)
 * shows at least one closed criterion.
 *
 * LEARNING CATEGORIES:
 * - ALGORITHM: Insights about process/approach improvement
 * - SYSTEM: Technical system improvements
 * (Determined by getLearningCategory utility)
 *
 * ERROR HANDLING:
 * - No active work, or no ISA / META.yaml: returns after one stderr line
 * - An existing learning file is never overwritten
 * - Anything unexpected throws to the caller, which isolates the step
 *
 * PERFORMANCE: <100ms (registry read, one ISA read, at most one file write)
 */

import { writeFileSync, existsSync, readFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { getISOTimestamp, getPSTDate } from './lib/time';
import { getLearningCategory, learningFilename } from './lib/learning-utils';
import { findArtifactPath, findActiveSessionByUUID } from './lib/isa-utils';
import { stripPrivateContent } from '../LIFEOS/TOOLS/CaptureEnvelope'; // public issue #2654, @drpaulobernardy
import { getLifeosDir } from "./lib/paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


const BASE_DIR = getLifeosDir();
const MEMORY_DIR = join(BASE_DIR, 'MEMORY');
const WORK_DIR = join(MEMORY_DIR, 'WORK');
const LEARNING_DIR = join(MEMORY_DIR, 'LEARNING');

/**
 * What an ISA's frontmatter actually carries. The previous shape was inherited
 * from the pre-v4 META.yaml era and asked for `lineage` and `source`, which no
 * ISA has ever written — so `files_changed.length` was always 0, `source` was
 * always undefined, preventing the significance test from passing. Use the fields
 * defined in ISAFormat.md so the hook can capture completed work.
 */
interface WorkMeta {
  title: string;
  task: string;
  created_at: string;
  started: string;
  completed_at: string | null;
  session_id: string;
  phase: string;
  progress: string;
}

function parseYaml(content: string): WorkMeta {
  // Simple YAML parser for our specific format
  const meta: any = {};
  const lines = content.split('\n');
  let currentKey = '';
  let inArray = false;
  let arrayKey = '';
  let lineageSubKey = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Handle array items
    if (trimmed.startsWith('- ') && inArray) {
      const value = trimmed.slice(2).replace(/^["']|["']$/g, '');
      if (arrayKey === 'lineage') {
        // Nested array in lineage — use tracked sub-key
        if (lineageSubKey) meta.lineage[lineageSubKey].push(value);
      } else {
        meta[arrayKey].push(value);
      }
      continue;
    }

    // Handle key: value pairs
    const match = trimmed.match(/^([a-z_]+):\s*(.*)$/);
    if (match) {
      const [, key, value] = match;
      currentKey = key;

      if (key === 'lineage') {
        meta.lineage = { tools_used: [], files_changed: [], agents_spawned: [] };
        inArray = false;
        continue;
      }

      if (value === '[]') {
        if (meta.lineage) {
          meta.lineage[key] = [];
        } else {
          meta[key] = [];
        }
        inArray = false;
      } else if (value === '') {
        if (meta.lineage && ['tools_used', 'files_changed', 'agents_spawned'].includes(key)) {
          meta.lineage[key] = [];
          arrayKey = 'lineage';
          lineageSubKey = key;
          inArray = true;
        } else {
          meta[key] = [];
          arrayKey = key;
          inArray = true;
        }
      } else {
        const cleanValue = value.replace(/^["']|["']$/g, '');
        if (meta.lineage && ['tools_used', 'files_changed', 'agents_spawned'].includes(key)) {
          meta.lineage[key] = cleanValue === 'null' ? [] : [cleanValue];
        } else {
          meta[key] = cleanValue === 'null' ? null : cleanValue;
        }
        inArray = false;
      }
    }
  }

  return meta as WorkMeta;
}

// The session's start instant: created_at when it parses, the current time otherwise.
// public PR #2368, @0ut5ider
function originDate(workMeta: WorkMeta): Date {
  const d = workMeta.created_at ? new Date(workMeta.created_at) : null;
  return d && !isNaN(d.getTime()) ? d : new Date();
}

function getMonthDir(category: 'SYSTEM' | 'ALGORITHM', origin: Date = new Date()): string {
  // Month directory follows the same principal-timezone start date as the filename.
  const yearMonth = getPSTDate(origin).substring(0, 7);

  const monthDir = join(LEARNING_DIR, category, yearMonth);

  if (!existsSync(monthDir)) {
    mkdirSync(monthDir, { recursive: true });
  }

  return monthDir;
}

function writeLearning(workMeta: WorkMeta, idealContent: string, closed: number, total: number, slug: string): void {
  // public issue #2654, @drpaulobernardy: <private> spans never reach MEMORY/LEARNING. The filename keeps the
  // original workMeta so its identity stays stable; only the written text and category see the stripped copies.
  const safeTitle = stripPrivateContent(workMeta.title ?? '').trim() || '(private)';
  idealContent = stripPrivateContent(idealContent ?? '');
  const category = getLearningCategory(safeTitle);
  const origin = originDate(workMeta);
  const monthDir = getMonthDir(category, origin);

  // Stable name from session start + identity, so a resume does not double-write and
  // same-title sessions ending in the same minute do not collide (public PR #2368, @0ut5ider).
  const filename = learningFilename(workMeta, slug, origin);
  const filepath = join(monthDir, filename);

  // Don't overwrite existing learnings
  if (existsSync(filepath)) {
    console.error(`[WorkCompletionLearning] Learning already exists: ${filename}`);
    return;
  }

  // Calculate session duration
  let duration = 'Unknown';
  if (workMeta.created_at && workMeta.completed_at) {
    const start = new Date(workMeta.created_at);
    const end = new Date(workMeta.completed_at);
    const minutes = Math.round((end.getTime() - start.getTime()) / 60000);
    if (minutes < 60) {
      duration = `${minutes} minutes`;
    } else {
      const hours = Math.floor(minutes / 60);
      const mins = minutes % 60;
      duration = `${hours}h ${mins}m`;
    }
  }

  const content = `# Work Completion Learning

**Title:** ${safeTitle}
**Duration:** ${duration}
**Category:** ${category}
**Session:** ${workMeta.session_id}

---

## Ideal State Criteria

${idealContent || 'Not specified'}

## What Was Done

- **Criteria closed:** ${closed}/${total}
- **Phase at close:** ${workMeta.phase || 'unknown'}

*Per-file and per-tool lineage is not recorded in ISA frontmatter. The change
record is git: \`git log -- <isa-path>\`.*

---

*Auto-captured by WorkCompletionLearning hook at session end*
`;

  writeFileSync(filepath, content);
  console.error(`[WorkCompletionLearning] Created learning: ${filename}`);
}

/**
 * Pre-ISA sessions keep their criteria in ISC.json. The counts come from its
 * `satisfaction` block so a legacy session that closed work is captured like an
 * ISA one; a read failure is reported, not folded into "No criteria closed"
 * (public issue #2514, @drpaulobernardy).
 */
export function readLegacyIsc(iscPath: string): { idealContent: string; closedClaims: number; totalClaims: number } {
  const out = { idealContent: '', closedClaims: 0, totalClaims: 0 };
  if (!existsSync(iscPath)) return out;
  try {
    const iscData = JSON.parse(readFileSync(iscPath, 'utf-8'));
    if (iscData.current?.criteria?.length > 0) {
      out.idealContent = '**Criteria:**\n' + iscData.current.criteria.map((c: string) => `- ${c}`).join('\n');
    }
    const s = iscData.satisfaction;
    if (s) {
      out.idealContent += `\n\n**Satisfaction:** ${s.satisfied}/${s.total} satisfied, ${s.partial} partial, ${s.failed} failed`;
      const closed = Number(s.satisfied);
      const total = Number(s.total);
      out.closedClaims = Number.isFinite(closed) && closed > 0 ? closed : 0;
      out.totalClaims = Number.isFinite(total) && total > 0 ? total : 0;
    }
  } catch (e) {
    console.error(`[WorkCompletionLearning] could not read ${iscPath}: ${e}`);
  }
  return out;
}

/**
 * The SessionEnd step: write a learning file for the session's ISA when the run closed
 * at least one criterion. SessionEndMaintenance.hook.ts calls it first, before
 * SessionCleanup closes the session's rows. Throws only on an unexpected failure; the
 * caller isolates it so the steps after it still run.
 */
export function run(sessionId: string | undefined): void {
  // Resolve the active work-session row for this hook UUID against
  // MEMORY/STATE/work.json (the canonical registry — replaces the
  // never-written `current-work.json` lookup).
  const active = sessionId ? findActiveSessionByUUID(sessionId) : null;
  if (!active) {
    if (sessionId) {
      console.error(`[WorkCompletionLearning] No active work session for sessionId=${sessionId}`);
    } else {
      console.error('[WorkCompletionLearning] No session_id from hook input — nothing to capture');
    }
    return;
  }
  const slug = active.slug;

  // Read work directory metadata — from ISA.md frontmatter (v4.1+),
  // legacy PRD.md frontmatter (v4.0), or META.yaml (pre-v4.0)
  const workPath = join(WORK_DIR, slug);
  const isaPath = findArtifactPath(slug);
  const metaPath = join(workPath, 'META.yaml');

  let workMeta: any = {};
  if (isaPath) {
    // v4.0+: Read from ISA.md / PRD.md frontmatter
    const isaContent = readFileSync(isaPath, 'utf-8');
    const fmMatch = isaContent.match(/^---\n([\s\S]*?)\n---/);
    if (fmMatch) {
      workMeta = parseYaml(fmMatch[1]);
    }
  } else if (existsSync(metaPath)) {
    // Legacy: Read from META.yaml
    const metaContent = readFileSync(metaPath, 'utf-8');
    workMeta = parseYaml(metaContent);
  } else {
    console.error('[WorkCompletionLearning] No ISA.md / PRD.md / META.yaml found');
    return;
  }

  // Update completed_at if not set
  if (!workMeta.completed_at) {
    workMeta.completed_at = getISOTimestamp();
  }

  // Extract criterion counts from the ISA's criteria section, or ISC.json (legacy).
  // The heading vocabulary is `## Criteria` today; `## Claims` / `## ISC
  // Criteria` are legacy spellings that ISAFormat.md still parses. The old
  // regex here matched neither `Claims` nor `ISC Criteria`, so it missed the
  // current convention outright — the same read-a-field-that-isn't-written
  // defect as the frontmatter above, in the same file.
  let idealContent = '';
  let closedClaims = 0;
  let totalClaims = 0;
  if (isaPath) {
    try {
      const isaContent = readFileSync(isaPath, 'utf-8');
      const iscMatch = isaContent.match(/## (?:Claims|ISC Criteria|IDEAL STATE CRITERIA|Criteria)[\s\S]*?(?=\n## |$)/);
      if (iscMatch) {
        closedClaims = (iscMatch[0].match(/- \[x\]/gi) || []).length;
        const unchecked = (iscMatch[0].match(/- \[ \]/g) || []).length;
        totalClaims = closedClaims + unchecked;
        if (totalClaims > 0) {
          idealContent = `**Criteria:** ${closedClaims}/${totalClaims} closed`;
        }
      }
    } catch (e) {
      // A failed read must not read as "No criteria closed" (public issue #2514, @drpaulobernardy).
      console.error(`[WorkCompletionLearning] could not read ${isaPath}: ${e}`);
    }
  } else {
    const legacy = readLegacyIsc(join(workPath, 'ISC.json'));
    idealContent = legacy.idealContent;
    closedClaims = legacy.closedClaims;
    totalClaims = legacy.totalClaims;
  }

  // Identity comes from the registry row when the ISA omits it — `title` and
  // `session_id` were never ISA frontmatter fields either, so every learning
  // file used to render "**Session:** undefined".
  workMeta.title = workMeta.title || workMeta.task || active.session?.task || slug;
  workMeta.session_id = workMeta.session_id || sessionId || 'unknown';
  workMeta.created_at = workMeta.created_at || workMeta.started || active.session?.started; // public PR #2368, @0ut5ider

  // Significance is "the run closed at least one criterion" — the one durable
  // signal an ISA actually records. The previous test asked for a files-changed
  // count and a MANUAL source that the ISA format does not supply.
  const hasSignificantWork = closedClaims > 0;

  // Significance depends on closed claims. CLAUDE_EFFORT affects the model's
  // budget and does not determine whether completed work is worth recording.
  if (hasSignificantWork) {
    writeLearning(workMeta, idealContent, closedClaims, totalClaims, slug);
  } else {
    console.error('[WorkCompletionLearning] No criteria closed this session, skipping learning capture');
  }
}
