/**
 * @version 1.0.7.14
 * change-detection.ts - Utilities for detecting LifeOS system changes
 *
 * Parses transcripts for file modification tool_use blocks and categorizes
 * changes to determine if background integrity maintenance is needed.
 */

import { readFileSync, existsSync } from 'fs';
import { join, basename, type PlatformPath } from 'path';
import { getLifeosDir, getClaudeDir } from './paths';
import { isWithin, nativePath, rootRelativeKey } from './portable-path';
import { forEachTranscriptLine } from './transcript-tail';

// ============================================================================
// Types
// ============================================================================

export interface FileChange {
  tool: 'Write' | 'Edit' | 'MultiEdit';
  path: string;
  category: ChangeCategory | null;
  isPhilosophical: boolean;
  isStructural: boolean;
}

export type ChangeCategory =
  | 'skill'
  | 'hook'
  | 'intent'
  | 'config'
  | 'core-system'
  | 'memory-system'
  | 'documentation';

export type SignificanceLabel = 'trivial' | 'minor' | 'moderate' | 'major' | 'critical';

export type ChangeType =
  | 'skill_update'
  | 'structure_change'
  | 'doc_update'
  | 'hook_update'
  | 'intent_update'
  | 'workflow_update' // name before 2026-10-08; old records still carry it
  | 'config_update'
  | 'tool_update'
  | 'multi_area';

export interface IntegrityState {
  last_run: string;
  last_changes_hash: string;
  cooldown_until: string | null;
}

// ============================================================================
// Path Constants
// ============================================================================

const LIFEOS_DIR = getLifeosDir();
// LifeOS spans TWO roots. CLAUDE_DIR (~/.claude) holds hooks, skills,
// settings.json, agents and CLAUDE.md; LIFEOS_DIR (~/.claude/LIFEOS) holds the
// data tree. Containment must accept both — see categorizeChange().
const CLAUDE_DIR = getClaudeDir();
const STATE_FILE = join(LIFEOS_DIR, 'MEMORY', 'STATE', 'integrity-state.json');

// Paths that are excluded from integrity checks
const EXCLUDED_PATHS = [
  'MEMORY/WORK/',
  'MEMORY/LEARNING/',
  'MEMORY/STATE/',
  'Plans/',
  'projects/',
  '.git/',
  'node_modules/',
  'ShellSnapshots/',
];

// High-priority paths that always warrant documentation
const HIGH_PRIORITY_PATHS = [
  'LIFEOS/',
  'LifeosSystemArchitecture.md',
  'SKILLSYSTEM.md',
  'MEMORYSYSTEM.md',
  'THEHOOKSYSTEM.md',
  'THEDELEGATIONSYSTEM.md',
  'THENOTIFICATIONSYSTEM.md',
  'settings.json',
];

// Philosophical/architectural patterns in paths
const PHILOSOPHICAL_PATTERNS = [
  /LIFEOS\//i,
  /ARCHITECTURE/i,
  /PRINCIPLES/i,
  /FOUNDING/i,
  /IDENTITY/i,
];

// Structural change patterns
const STRUCTURAL_PATTERNS = [
  /\/SKILL\.md$/i,           // Skill definitions
  /\/Intents\//i,         // Intent routing
  /settings\.json$/i,        // Configuration
  /frontmatter/i,            // Metadata changes
];

// ============================================================================
// Transcript Parsing
// ============================================================================

/**
 * Parse tool_use blocks from a transcript that modify files.
 * Extracts Write, Edit, and MultiEdit operations.
 */
export function parseToolUseBlocks(transcriptPath: string): FileChange[] {
  try {
    if (!existsSync(transcriptPath)) {
      console.error('[ChangeDetection] Transcript not found:', transcriptPath);
      return [];
    }

    const changes: FileChange[] = [];
    const seenPaths = new Set<string>();

    // Streamed line by line (bounded memory): a session transcript can be far larger than RAM headroom,
    // and a full read here pushed the Stop hooks to gigabytes. Only lines with a tool_use
    // block can carry a file change, so the rest are skipped without parsing.
    forEachTranscriptLine(transcriptPath, (line) => {
      if (!line.trim()) return;
      if (!line.includes('"tool_use"')) return;

      try {
        const entry = JSON.parse(line);

        // Look for assistant messages with tool_use
        if (entry.type === 'assistant' && entry.message?.content) {
          const contentArray = Array.isArray(entry.message.content)
            ? entry.message.content
            : [];

          for (const block of contentArray) {
            if (block.type !== 'tool_use') continue;

            const toolName = block.name;
            const input = block.input || {};

            // Handle Write, Edit, MultiEdit tools
            if (toolName === 'Write' && input.file_path) {
              const path = normalizeToRelativePath(input.file_path);
              if (!seenPaths.has(path)) {
                seenPaths.add(path);
                changes.push(createFileChange('Write', path));
              }
            } else if (toolName === 'Edit' && input.file_path) {
              const path = normalizeToRelativePath(input.file_path);
              if (!seenPaths.has(path)) {
                seenPaths.add(path);
                changes.push(createFileChange('Edit', path));
              }
            } else if (toolName === 'MultiEdit' && input.edits) {
              for (const edit of input.edits) {
                if (edit.file_path) {
                  const path = normalizeToRelativePath(edit.file_path);
                  if (!seenPaths.has(path)) {
                    seenPaths.add(path);
                    changes.push(createFileChange('Edit', path));
                  }
                }
              }
            }
          }
        }
      } catch {
        // Skip invalid JSON lines
      }
    });

    return changes;
  } catch (error) {
    console.error('[ChangeDetection] Error parsing transcript:', error);
    return [];
  }
}

/**
 * Normalize an absolute path to relative (to LIFEOS_DIR).
 */
/**
 * Path-boundary prefix test: `p` is `root` itself or a descendant. A bare
 * startsWith is a STRING test, not a path test — `~/.claude-backup` and
 * `~/.claude/LIFEOS-backup` both passed it and got treated as live system
 * changes (public issue #1797, @Steffen025).
 */
function isUnderDir(p: string, root: string): boolean {
  // isWithin, not `root + '/'`, which matched no Windows path (public PR #2573, @JuckZ).
  return isWithin(p, root);
}

function normalizeToRelativePath(absolutePath: string): string {
  if (isUnderDir(absolutePath, LIFEOS_DIR)) {
    return rootRelativeKey(LIFEOS_DIR, absolutePath) ?? absolutePath;
  }
  return absolutePath;
}

/**
 * Create a FileChange object with categorization.
 */
function createFileChange(tool: 'Write' | 'Edit', path: string): FileChange {
  const slashPath = path.split(nativePath.sep).join('/');
  return {
    tool,
    path,
    category: categorizeChange(path),
    isPhilosophical: isPhilosophicalPath(slashPath),
    isStructural: isStructuralPath(slashPath),
  };
}

// ============================================================================
// Change Categorization
// ============================================================================

/**
 * Categorize a file path by its location in the LifeOS system.
 */
export function categorizeChange(filePath: string, paths: PlatformPath = nativePath): ChangeCategory | null {
  const path = filePath.split(paths.sep).join('/');
  // Check exclusions first
  for (const excluded of EXCLUDED_PATHS) {
    if (path.includes(excluded)) {
      return null;
    }
  }

  // Check if path is within LifeOS. Transcripts always record ABSOLUTE paths,
  // and hooks / skills / settings.json live under CLAUDE_DIR, not LIFEOS_DIR —
  // so testing LIFEOS_DIR alone returned null for every hook, skill and config
  // edit. That silently emptied the `category !== null` filter in
  // isSignificantChange() and shouldDocumentChanges(), and the integrity and
  // documentation pipelines never fired for hook or skill work, which is most
  // system work. Classify hook changes explicitly so the summary counts them.
  const absolutePath = paths.isAbsolute(filePath) ? filePath : paths.join(CLAUDE_DIR, filePath);
  // Path-boundary test, not string prefix (public issue #1797, @Steffen025).
  if (!isWithin(absolutePath, CLAUDE_DIR, paths) && !isWithin(absolutePath, LIFEOS_DIR, paths)) {
    return null;
  }

  // Categorize by path pattern
  if (path.includes('skills/')) {
    // Exclude personal/private skills (prefixed with _ by convention)
    const skillMatch = path.match(/skills\/(_[^/]+)/);
    if (skillMatch) return null;
    if (path.includes('/Intents/')) return 'intent';
    if (path.match(/LIFEOS\/DOCUMENTATION\/(?:LifeosSystemArchitecture|Hooks\/HookSystem|Memory\/MemorySystem|Skills\/SkillSystem)/)) return 'core-system';
    return 'skill';
  }

  if (path.includes('hooks/')) return 'hook';
  if (path.includes('MEMORY/SYSTEMUPDATES/')) return 'documentation';
  if (path.includes('MEMORY/')) return 'memory-system';
  if (path.endsWith('settings.json')) return 'config';
  if (path.endsWith('.md') && !path.includes('WORK/')) return 'documentation';

  return null;
}

/**
 * Check if a path represents philosophical/architectural content.
 */
function isPhilosophicalPath(path: string): boolean {
  for (const pattern of PHILOSOPHICAL_PATTERNS) {
    if (pattern.test(path)) return true;
  }
  for (const highPriority of HIGH_PRIORITY_PATHS) {
    if (path.includes(highPriority)) return true;
  }
  return false;
}

/**
 * Check if a path represents structural content (SKILL.md, intents, config).
 */
function isStructuralPath(path: string): boolean {
  for (const pattern of STRUCTURAL_PATTERNS) {
    if (pattern.test(path)) return true;
  }
  return false;
}

// ============================================================================
// Significance Detection
// ============================================================================

/**
 * Determine if changes are significant enough to warrant background integrity check.
 */
export function isSignificantChange(changes: FileChange[]): boolean {
  // Filter to only LifeOS system changes
  const systemChanges = changes.filter(c => c.category !== null);

  if (systemChanges.length === 0) return false;

  // Always significant if philosophical or structural changes
  if (systemChanges.some(c => c.isPhilosophical || c.isStructural)) {
    return true;
  }

  // Significant if multiple files in same domain
  const categories = new Set(systemChanges.map(c => c.category));
  if (categories.size >= 1 && systemChanges.length >= 2) {
    return true;
  }

  // Significant if any skill, hook, or core-system change
  const importantCategories: ChangeCategory[] = ['skill', 'hook', 'core-system', 'intent'];
  if (systemChanges.some(c => importantCategories.includes(c.category!))) {
    return true;
  }

  return false;
}

/**
 * Check if changes warrant documentation.
 * UPDATED: Lower thresholds for more granular, frequent documentation.
 * Philosophy: File system is cheap, more signal is valuable.
 */
export function shouldDocumentChanges(changes: FileChange[], paths: PlatformPath = nativePath): boolean {
  const systemChanges = changes.filter(c => c.category !== null);

  // No changes to document
  if (systemChanges.length === 0) return false;

  // Always document philosophical or structural changes
  if (systemChanges.some(c => c.isPhilosophical || c.isStructural)) {
    return true;
  }

  // Document ANY skill, hook, intent, core-system, or config change
  const importantCategories: ChangeCategory[] = ['skill', 'hook', 'intent', 'core-system', 'config'];
  if (systemChanges.some(c => c.category && importantCategories.includes(c.category))) {
    return true;
  }

  // Document if 2+ files changed (lowered from 3+)
  if (systemChanges.length >= 2) {
    return true;
  }

  // Document new file creation in system areas
  const newFiles = systemChanges.filter(c => c.tool === 'Write');
  if (newFiles.length > 0) return true;

  // Document any tool file changes (.ts in Tools/)
  if (systemChanges.some(c => c.path.split(paths.sep).join('/').includes('/Tools/') && c.path.endsWith('.ts'))) {
    return true;
  }

  return false;
}

// ============================================================================
// Throttling
// ============================================================================

// Reduced from 5 to 2 minutes for more frequent documentation updates
const COOLDOWN_MINUTES = 2;

/**
 * Read the current integrity state.
 */
export function readIntegrityState(): IntegrityState | null {
  try {
    if (!existsSync(STATE_FILE)) return null;
    const content = readFileSync(STATE_FILE, 'utf-8');
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/**
 * Check if we're within the cooldown period.
 */
export function isInCooldown(): boolean {
  const state = readIntegrityState();
  if (!state?.cooldown_until) return false;

  const cooldownUntil = new Date(state.cooldown_until);
  return new Date() < cooldownUntil;
}

/**
 * Generate a hash of changes for deduplication.
 */
export function hashChanges(changes: FileChange[]): string {
  const sorted = changes
    .map(c => `${c.tool}:${c.path}`)
    .sort()
    .join('|');

  // Simple hash
  let hash = 0;
  for (let i = 0; i < sorted.length; i++) {
    const char = sorted.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return hash.toString(16);
}

/**
 * Check if changes are duplicates of the last run.
 */
export function isDuplicateRun(changes: FileChange[]): boolean {
  const state = readIntegrityState();
  if (!state?.last_changes_hash) return false;

  const currentHash = hashChanges(changes);
  return currentHash === state.last_changes_hash;
}

/**
 * Get the cooldown end time.
 */
export function getCooldownEndTime(): string {
  const now = new Date();
  now.setMinutes(now.getMinutes() + COOLDOWN_MINUTES);
  return now.toISOString();
}

// ============================================================================
// Significance and Change Type Determination
// ============================================================================

/**
 * Determine the significance label based on change characteristics.
 */
export function determineSignificance(changes: FileChange[]): SignificanceLabel {
  const count = changes.length;
  const hasStructural = changes.some(c => c.isStructural);
  const hasPhilosophical = changes.some(c => c.isPhilosophical);
  const hasNewFiles = changes.some(c => c.tool === 'Write');

  const categories = new Set(changes.map(c => c.category).filter(Boolean));
  const hasCoreSystem = changes.some(c => c.category === 'core-system');
  const hasHooks = changes.some(c => c.category === 'hook');
  const hasSkills = changes.some(c => c.category === 'skill');

  // Critical: breaking changes, major restructuring
  if (hasStructural && hasPhilosophical && count >= 5) {
    return 'critical';
  }

  // Major: new skills/intents, architectural decisions
  if (hasNewFiles && (hasStructural || hasPhilosophical)) {
    return 'major';
  }
  if (hasCoreSystem || (categories.size >= 3)) {
    return 'major';
  }
  if (hasHooks && count >= 3) {
    return 'major';
  }

  // Moderate: multi-file updates, small features
  if (count >= 3 || categories.size >= 2) {
    return 'moderate';
  }
  if (hasSkills && count >= 2) {
    return 'moderate';
  }

  // Minor: single file doc updates
  if (count === 1 && !hasStructural && !hasPhilosophical) {
    return 'minor';
  }

  // Trivial: only if very small doc changes
  if (count === 1 && changes[0].category === 'documentation') {
    return 'trivial';
  }

  return 'minor';
}

/**
 * Determine the change type based on affected files.
 */
export function inferChangeType(changes: FileChange[]): ChangeType {
  const categories = changes.map(c => c.category).filter(Boolean);
  const uniqueCategories = new Set(categories);

  // Multi-area if touching 3+ categories
  if (uniqueCategories.size >= 3) {
    return 'multi_area';
  }

  // Single category cases
  if (uniqueCategories.size === 1) {
    const cat = [...uniqueCategories][0];
    switch (cat) {
      case 'skill': return changes.some(c => c.isStructural) ? 'structure_change' : 'skill_update';
      case 'hook': return 'hook_update';
      case 'intent': return 'intent_update';
      case 'config': return 'config_update';
      case 'core-system': return 'structure_change';
      case 'documentation': return 'doc_update';
      default: return 'skill_update';
    }
  }

  // Two categories - pick the more significant one
  if (uniqueCategories.has('hook')) return 'hook_update';
  if (uniqueCategories.has('skill')) return 'skill_update';
  if (uniqueCategories.has('intent')) return 'intent_update';
  if (uniqueCategories.has('config')) return 'config_update';

  return 'multi_area';
}

/**
 * Generate a descriptive 4-8 word title based on the changes.
 */
export function generateDescriptiveTitle(changes: FileChange[], pathApi: PlatformPath = nativePath): string {
  const paths = changes.map(c => c.path.split(pathApi.sep).join('/'));

  // Extract skill names
  const skillNames = new Set<string>();
  for (const p of paths) {
    const match = p.match(/skills\/([^/]+)\//);
    if (match && match[1] !== 'LifeOS') skillNames.add(match[1]);
  }

  // Detect file types
  const hasSkillMd = paths.some(p => p.endsWith('SKILL.md'));
  const hasIntents = paths.some(p => p.includes('/Intents/'));
  const hasTools = paths.some(p => p.includes('/Tools/') && p.endsWith('.ts'));
  const hasHooks = paths.some(p => p.includes('hooks/'));
  const hasConfig = paths.some(p => p.endsWith('settings.json'));
  const hasCoreSystem = paths.some(p => p.match(/LIFEOS\/DOCUMENTATION\/(?:LifeosSystemArchitecture|Hooks\/HookSystem|Memory\/MemorySystem|Skills\/SkillSystem)/));
  const hasCoreUser = paths.some(p => p.includes('LIFEOS/USER/'));

  let title = '';

  // Single skill update
  if (skillNames.size === 1) {
    const skill = [...skillNames][0];
    if (hasSkillMd) {
      title = `${skill} Skill Definition Update`;
    } else if (hasIntents) {
      const intentNames = paths
        .filter(p => p.includes('/Intents/'))
        .map(p => basename(p, '.md'));
      if (intentNames.length === 1) {
        title = `${skill} ${intentNames[0]} Intent Update`;
      } else {
        title = `${skill} Intents Updated`;
      }
    } else if (hasTools) {
      const toolNames = paths
        .filter(p => p.includes('/Tools/'))
        .map(p => basename(p, '.ts'));
      if (toolNames.length === 1) {
        title = `${skill} ${toolNames[0]} Tool Update`;
      } else {
        title = `${skill} Tools Updated`;
      }
    } else {
      title = `${skill} Skill Files Updated`;
    }
  }
  // Multiple skills
  else if (skillNames.size > 1 && skillNames.size <= 3) {
    const skills = [...skillNames].slice(0, 3).join(' and ');
    title = `${skills} Skills Updated`;
  }
  // Hook changes
  else if (hasHooks) {
    const hookNames = paths
      .filter(p => p.includes('hooks/'))
      .map(p => basename(p, '.ts').replace('.hook', ''));
    if (hookNames.length === 1) {
      title = `${hookNames[0]} Hook Updated`;
    } else if (hookNames.length <= 3) {
      title = `${hookNames.slice(0, 3).join(', ')} Hooks Updated`;
    } else {
      title = `Hook System Updates`;
    }
  }
  // Config changes
  else if (hasConfig) {
    title = 'System Configuration Updated';
  }
  // Core system changes
  else if (hasCoreSystem) {
    const docNames = paths
      .filter(p => p.match(/LIFEOS\/DOCUMENTATION\/(?:LifeosSystemArchitecture|Hooks\/HookSystem|Memory\/MemorySystem|Skills\/SkillSystem)/))
      .map(p => basename(p, '.md'));
    if (docNames.length === 1) {
      title = `${docNames[0]} Documentation Updated`;
    } else {
      title = 'LifeOS System Documentation Updated';
    }
  }
  // Core user changes
  else if (hasCoreUser) {
    const docNames = paths
      .filter(p => p.includes('LIFEOS/USER/'))
      .map(p => basename(p, '.md'));
    if (docNames.length === 1) {
      title = `${docNames[0]} User Config Updated`;
    } else {
      title = 'User Configuration Updated';
    }
  }
  // Fallback
  else {
    const categories = new Set(changes.map(c => c.category).filter(Boolean));
    if (categories.size === 1) {
      const cat = [...categories][0];
      title = `${capitalize(cat || 'System')} Updates Applied`;
    } else {
      title = 'Multi-Area System Updates Applied';
    }
  }

  // Ensure 4-8 words
  const words = title.split(/\s+/);
  if (words.length < 4) {
    title = `LifeOS ${title}`;
  } else if (words.length > 8) {
    title = words.slice(0, 8).join(' ');
  }

  return title;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
