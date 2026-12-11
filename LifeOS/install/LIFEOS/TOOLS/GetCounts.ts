#!/usr/bin/env bun
/**
 * @version 1.0.7.20
 */
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


/**
 * GetCounts.ts - Single Source of Truth for LifeOS System Counts
 *
 * PURPOSE:
 * Provides deterministic, consistent counts for LifeOS system metrics.
 * Banner.ts reads its counts from this tool; any other surface that shows
 * these counts uses it too, so the numbers match (public issue #2725, @drpaulobernardy).
 *
 * COUNTING METHODOLOGY:
 * - Skills: Directories in skills/ that contain a SKILL.md file
 * - Intents: .md files in any skill Intents/ directory (recursive)
 * - Hooks: unique commands registered in settings.json hooks.<event>[].hooks[].command (active only)
 * - Signals: .md files in MEMORY/LEARNING/ (recursive)
 * - Files: All files in LIFEOS/USER/ (recursive)
 * - Work: Directories in MEMORY/WORK/ (depth 1)
 * - Research: .md and .json files in MEMORY/RESEARCH/ (recursive)
 *
 * USAGE:
 *   bun run GetCounts.ts           # JSON output
 *   bun run GetCounts.ts --shell   # Shell-sourceable output
 *   bun run GetCounts.ts --single skills  # Single value output
 *
 * OUTPUT (JSON):
 *   {"skills":10,"intents":20,"hooks":5,"signals":100,"files":30}
 *
 * OUTPUT (--shell):
 *   skills_count=10
 *   intents_count=20
 *   hooks_count=5
 *   signals_count=100
 *   files_count=30
 */

import { readdirSync, readFileSync, existsSync, statSync } from "fs";
import { join } from "path";
import { homedir } from "node:os";
import { getClaudeDir, getLifeosDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const CLAUDE_DIR = getClaudeDir();
// skills/, hooks/, settings.json live under CLAUDE_DIR.
// MEMORY/, USER/ live under LIFEOS_DIR (which is CLAUDE_DIR/LIFEOS).
const LIFEOS_DIR = getLifeosDir(); // resolver owns CLAUDE_CONFIG_DIR > LIFEOS_DIR precedence (public issue #1968)

/**
 * Read failures, so a count that is 0 because something could not be read never looks like a real 0.
 * Only ENOENT is quiet (a fresh install has no hooks, skills or work yet); EACCES, EIO, a settings.json
 * that does not parse and the like are printed on stderr, one line each. stdout and the exit code are
 * unchanged: callers that parse stdout or treat a nonzero exit as failure keep working.
 * public issue #2510, @drpaulobernardy
 */
export const problems: string[] = [];
function noteReadFailure(what: string, path: string, e: unknown): void {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") return;
  const msg = `[GetCounts] ${what}: cannot read ${path}: ${(e as Error)?.message ?? e}`;
  problems.push(msg);
  console.error(msg);
}

interface Counts {
  skills: number;
  intents: number;
  hooks: number;
  signals: number;
  files: number;
  work: number;
  research: number;
}

/**
 * Count files matching criteria recursively
 */
export function countFilesRecursive(dir: string, extension?: string): number {
  let count = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        count += countFilesRecursive(fullPath, extension);
      } else if (entry.isFile()) {
        if (!extension || entry.name.endsWith(extension)) {
          count++;
        }
      }
    }
  } catch (e) {
    noteReadFailure("files", dir, e); // a missing directory is a real zero; anything else is not
  }
  return count;
}

/**
 * Count .md files inside any skill Intents directory
 */
function countIntentFiles(dir: string): number {
  let count = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === 'intents' && !dir.endsWith('/skills')) {
          // Found an Intents directory - count all .md files inside
          count += countFilesRecursive(fullPath, '.md');
        } else {
          // Recurse into subdirectories to find more Intents dirs
          count += countIntentFiles(fullPath);
        }
      }
    }
  } catch (e) {
    noteReadFailure("intents", dir, e);
  }
  return count;
}

/**
 * Count skills (directories with SKILL.md file)
 */
export function countSkills(skillsDir: string = join(CLAUDE_DIR, "skills")): number {
  let count = 0;
  try {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      // Handle both real directories and symlinks to directories
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        // A dangling link is one skill that does not exist, not a reason to stop counting the rest.
        try { isDir = statSync(join(skillsDir, entry.name)).isDirectory(); } catch (e) { noteReadFailure("skills", join(skillsDir, entry.name), e); }
      }
      if (isDir) {
        const skillFile = join(skillsDir, entry.name, "SKILL.md");
        if (existsSync(skillFile)) {
          count++;
        }
      }
    }
  } catch (e) {
    noteReadFailure("skills", skillsDir, e); // absent skills/ is a real zero on a fresh install
  }
  return count;
}

/**
 * Count active hooks: unique commands registered under `hooks.<event>[].hooks[].command`
 * in settings.json. Dormant hook files on disk that aren't wired to any event do NOT
 * count — only what Claude Code will actually fire.
 */
export function countHooks(settingsPath: string = join(getClaudeDir(), "settings.json")): number {
  if (!existsSync(settingsPath)) return 0; // fresh install: a real zero
  try {
    const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    const events = settings.hooks ?? {};
    const unique = new Set<string>();
    for (const matchers of Object.values(events)) {
      if (!Array.isArray(matchers)) continue;
      for (const matcher of matchers) {
        const list = (matcher as { hooks?: unknown }).hooks;
        if (!Array.isArray(list)) continue;
        for (const h of list) {
          const cmd = (h as { command?: unknown }).command;
          if (typeof cmd === 'string' && cmd.length > 0) unique.add(cmd);
        }
      }
    }
    return unique.size;
  } catch (e) {
    noteReadFailure("hooks", settingsPath, e); // unreadable or not JSON: the 0 below is not a count
    return 0;
  }
}

// Per-key computation. Each function is invoked only when its key is requested.
// In --single mode we run exactly one; in --shell / default mode we run all.
function countWork(): number {
  let count = 0;
  try {
    for (const entry of readdirSync(join(LIFEOS_DIR, "MEMORY/WORK"), { withFileTypes: true })) {
      if (entry.isDirectory()) count++;
    }
  } catch (e) { noteReadFailure("work", join(LIFEOS_DIR, "MEMORY/WORK"), e); }
  return count;
}

const COMPUTERS: Record<keyof Counts, () => number> = {
  skills: countSkills,
  intents: () => countIntentFiles(join(CLAUDE_DIR, "skills")),
  hooks: countHooks,
  signals: () => countFilesRecursive(join(LIFEOS_DIR, "MEMORY/LEARNING"), ".md"),
  files: () => countFilesRecursive(join(LIFEOS_DIR, "USER")),
  work: countWork,
  research: () => countFilesRecursive(join(LIFEOS_DIR, "MEMORY/RESEARCH"), ".md") +
                  countFilesRecursive(join(LIFEOS_DIR, "MEMORY/RESEARCH"), ".json"),
};

function getCounts(only?: keyof Counts): Counts {
  const out: Counts = { skills: 0, intents: 0, hooks: 0, signals: 0, files: 0, work: 0, research: 0 };
  if (only) {
    out[only] = COMPUTERS[only]();
  } else {
    for (const k of Object.keys(COMPUTERS) as Array<keyof Counts>) {
      out[k] = COMPUTERS[k]();
    }
  }
  return out;
}

function main(): void {
  // CLI handling
  const args = process.argv.slice(2);
  const shellMode = args.includes('--shell');
  const singleArg = args.find(a => a.startsWith('--single'));
  // `workflows` and `procedures` are the older keys; they still answer with the intent count.
  const singleKeyRaw = singleArg ? args[args.indexOf(singleArg) + 1] : null;
  const singleKey = (singleKeyRaw === "workflows" || singleKeyRaw === "procedures") ? "intents" : singleKeyRaw;

  const validSingle = singleKey && singleKey in COMPUTERS ? (singleKey as keyof Counts) : undefined;
  const counts = getCounts(validSingle);

  if (singleKey && singleKey in counts) {
    // Output just the single value (for use in shell scripts)
    console.log(counts[singleKey as keyof Counts]);
  } else if (shellMode) {
    // Output as shell-sourceable variables
    console.log(`skills_count=${counts.skills}`);
    console.log(`intents_count=${counts.intents}`);
    console.log(`hooks_count=${counts.hooks}`);
    console.log(`signals_count=${counts.signals}`);
    console.log(`files_count=${counts.files}`);
    console.log(`work_count=${counts.work}`);
    console.log(`research_count=${counts.research}`);
  } else {
    // JSON output (default)
    console.log(JSON.stringify(counts));
  }
}

if (import.meta.main) main();
