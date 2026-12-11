#!/usr/bin/env bun
/**
 * @version 1.0.3.13
 * MutationTier — four-tier autonomic-mutation boundary classifier.
 *
 * LifeOS autonomic memory subsystem, F8.
 *
 * Classifies any absolute path under ~/.claude/ into one of four tiers that
 * govern what the Memory Reviewer subprocess is allowed to do with it:
 *
 *   Tier A — fully autonomic. Reviewer Phase 1 may set-overwrite via MemoryWriter.
 *            (the two _MEMORY.md hot-layer files)
 *
 *   Tier B — logged-append only. Reviewer Phase 2 may append, writing a row to
 *            tier-b-writes.jsonl per write.
 *            (PROJECTS.md, CONTACTS.md, anything under MEMORY/KNOWLEDGE/)
 *
 *   Tier C — propose-only. Reviewer Phase 1 may queue an identity-doctrine
 *            proposal to be queued for principal review (loud) or applied silently
 *            (quiet) per the confidence threshold; never direct-Edit.
 *            (PRINCIPAL_IDENTITY, DA_IDENTITY, WRITINGSTYLE, DEFINITIONS,
 *            CANONICAL_CONTENT, RESUME)
 *
 *   Tier D — untouchable. Reviewer dispatcher rejects any Edit attempt.
 *            (default for everything not on a Tier A/B/C list)
 *
 * The classifier is an ALLOWLIST, not a denylist (ISC-105): a new file added
 * to ~/.claude/ is by default unreachable to the reviewer. Tier classifications
 * are hard-coded in this file (ISC-106): there is no config-file override
 * path — changing a tier requires editing this code, reviewing, committing.
 *
 * CLI:
 *   bun MutationTier.ts classify <absolute-path>
 *   bun MutationTier.ts test                       (smoke test — exit 0 on pass)
 */

// public issue #1747, @umair-a11y — isAbsolute()/sep instead of hardcoded "/"
import { resolve as pathResolve, isAbsolute, sep, dirname, basename } from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import { getPrincipalName } from "../../hooks/lib/identity";
import { getClaudeDir } from "./Paths"; // public issue #1665 @rogdex24, #1584 @ramazanpolat — aliased resolve sites missed by the 09-03 sweep

// ── Constants ──

const CLAUDE_ROOT = getClaudeDir();

export type Tier = "A" | "B" | "C" | "D";

/**
 * Canonical form of a path: the realpath of its nearest existing ancestor with the not-yet-existing
 * remainder re-attached. Dereferences every symlink in the existing part, so an allowed-looking path
 * that is a link to a protected file (or the LIFEOS/USER and LIFEOS/MEMORY links into the private
 * USER_DATA repo) classifies by where it really lands. Code invariant: realpath BEFORE the boundary check.
 *
 * Returns null when the canonical identity cannot be established: a component that exists as an entry
 * but will not resolve (a dangling or looping symlink, an unreadable directory). Only a genuinely
 * absent component (ENOENT/ENOTDIR on lstat) is climbed past and re-attached.
 */
export function canonicalPath(p: string): string | null {
  const abs = pathResolve(p);
  const tail: string[] = [];
  let probe = abs;
  for (;;) {
    try { return pathResolve(realpathSync(probe), ...[...tail].reverse()); } catch { /* resolve failed: absent, or unresolvable */ }
    try {
      lstatSync(probe);
      return null; // the entry is there but cannot be resolved: never guess where it lands
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
    const up = dirname(probe);
    if (up === probe) return abs;
    tail.push(basename(probe));
    probe = up;
  }
}

/** Sanctioned homes for autonomic writes: the USER and MEMORY trees (wherever their links really land). */
const SANCTIONED_ROOTS = ["LIFEOS/USER", "LIFEOS/MEMORY"];
/** System destinations no allowlist entry may ever resolve to, whatever link it travels through. */
const PROTECTED_DESTINATIONS = [
  "hooks", "settings.json", "settings.local.json", "CLAUDE.md", ".env", "agents", "commands", "skills",
  "Plugins", "LIFEOS/TOOLS", "LIFEOS/CONSTITUTION.md",
];
const within = (c: string, dir: string): boolean => c === dir || c.startsWith(dir + sep);

/**
 * The canonical destination of one allowlist entry, or null when that destination is not a sanctioned
 * user-data location: it must sit strictly inside a canonical USER/MEMORY root and never at or under a
 * protected system destination. An entry that is a link into code or settings is dropped, so its tier
 * falls to D instead of being granted to the link's target.
 */
function admissibleEntry(root: string, rel: string): string | null {
  const c = canonicalPath(pathResolve(root, rel));
  if (c === null) return null;
  const sanctioned = SANCTIONED_ROOTS.map((r) => canonicalPath(pathResolve(root, r))).filter((r): r is string => r !== null);
  const protectedDest = PROTECTED_DESTINATIONS.map((r) => canonicalPath(pathResolve(root, r))).filter((r): r is string => r !== null);
  // A sanctioned root that itself resolves onto (or around) a protected destination sanctions nothing.
  const usable = sanctioned.filter((s) => !protectedDest.some((d) => within(s, d) || within(d, s)));
  if (!usable.some((s) => c !== s && c.startsWith(s + sep))) return null;
  if (protectedDest.some((d) => within(c, d))) return null;
  return c;
}

/** The tier allowlists under one root, every entry canonicalized the same way the candidate path is. */
export interface TierTable {
  a: ReadonlySet<string>;
  bFiles: ReadonlySet<string>;
  bPrefixes: readonly string[];
  c: ReadonlySet<string>;
}
export function buildTierTable(root: string): TierTable {
  // Autonomic tiers (A, B) are granted only to sanctioned user-data destinations.
  const grant = (rels: string[]): string[] => rels.map((r) => admissibleEntry(root, r)).filter((c): c is string => c !== null);
  // Tier C is a restriction, not a grant: every resolvable identity stays listed so the most restrictive tier still wins.
  const restrict = (rels: string[]): string[] => rels.map((r) => canonicalPath(pathResolve(root, r))).filter((c): c is string => c !== null);
  return {
    // Tier A: fully-autonomic memory hot-layer files.
    a: new Set(grant(["LIFEOS/USER/PRINCIPAL/PRINCIPAL_MEMORY.md", "LIFEOS/USER/DIGITAL_ASSISTANT/DA_MEMORY.md"])),
    // Tier B: append-with-audit files (exact match) and prefixes (any file beneath the dir).
    bFiles: new Set(grant(["LIFEOS/USER/PROJECTS.md", "LIFEOS/USER/CONTACTS.md"])),
    bPrefixes: grant(["LIFEOS/MEMORY/KNOWLEDGE", "LIFEOS/MEMORY/IDEAS"]).map((c) => c + sep),
    // Tier C: propose-only identity-doctrine files (exact match).
    c: new Set(restrict([
      "LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md",
      "LIFEOS/USER/DIGITAL_ASSISTANT/DA_IDENTITY.md",
      "LIFEOS/USER/PRINCIPAL/WRITINGSTYLE.md",
      "LIFEOS/USER/DEFINITIONS.md",
      "LIFEOS/USER/CANONICAL_CONTENT.md",
      "LIFEOS/USER/PRINCIPAL/RESUME.md",
    ])),
  };
}

/** Classify against an explicit table. The most restrictive matching tier wins, so an allowlist entry that is itself a link cannot lower a protected file. */
export function classifyWith(table: TierTable, absolutePath: string): Tier {
  if (!isAbsolute(absolutePath)) return "D";
  const abs = canonicalPath(absolutePath);
  if (abs === null) return "D"; // canonical identity cannot be established: untouchable
  if (table.c.has(abs)) return "C";
  if (table.bFiles.has(abs) || table.bPrefixes.some((prefix) => abs.startsWith(prefix))) return "B";
  if (table.a.has(abs)) return "A";
  return "D";
}

// Built once per process, at first use: a link planted after the process started cannot move an allowlist entry.
let TABLE: TierTable | undefined;

// ── Public API ──

/**
 * Classify an absolute path into one of four mutation tiers.
 *
 * The argument MUST be absolute (caller should `path.resolve()` first). Symlinks
 * are dereferenced HERE (canonicalPath: realpath of the nearest existing ancestor),
 * and the allowlists are canonicalized the same way, so a link whose own name looks
 * allowed (a KNOWLEDGE/ file pointing at an identity file) classifies by its target
 * (2026-10-13).
 *
 * Returns 'D' (untouchable) for any path that is not explicitly on a higher
 * tier's allowlist. This default-deny posture is intentional: a brand-new file
 * added to ~/.claude/ is unreachable to the reviewer until a code change
 * explicitly raises its tier.
 */
export function getTier(absolutePath: string): Tier {
  // Relative paths are always Tier D (the dispatcher should resolve first, but we don't trust the caller).
  // Symlinks are dereferenced here: the candidate and every allowlist entry are compared by canonical path.
  return classifyWith((TABLE ??= buildTierTable(CLAUDE_ROOT)), absolutePath);
}

/**
 * Human-readable tier name for logs / error messages.
 */
export function tierLabel(t: Tier): string {
  switch (t) {
    case "A": return "A (autonomic set-overwrite)";
    case "B": return "B (append + audit)";
    case "C": return "C (propose-only)";
    case "D": return "D (untouchable)";
  }
}

// ── CLI ──

function smokeTest(): number {
  console.log("MutationTier smoke test starting…");

  interface Case {
    path: string;
    expected: Tier;
    why: string;
  }

  const cases: Case[] = [
    // Tier A — the two memory files
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/USER/PRINCIPAL/PRINCIPAL_MEMORY.md"),
      expected: "A",
      why: "PRINCIPAL_MEMORY.md is hot-layer autonomic",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/USER/DIGITAL_ASSISTANT/DA_MEMORY.md"),
      expected: "A",
      why: "DA_MEMORY.md is hot-layer autonomic",
    },

    // Tier B — exact-match
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/USER/PROJECTS.md"),
      expected: "B",
      why: "PROJECTS.md is append-with-audit",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/USER/CONTACTS.md"),
      expected: "B",
      why: "CONTACTS.md is append-with-audit",
    },

    // Tier B — KNOWLEDGE prefix
    {
      path: pathResolve(CLAUDE_ROOT, `LIFEOS/MEMORY/KNOWLEDGE/People/${getPrincipalName()}.md`),
      expected: "B",
      why: "KNOWLEDGE/People/* is append-with-audit",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/MEMORY/KNOWLEDGE/Ideas/some-idea.md"),
      expected: "B",
      why: "KNOWLEDGE/Ideas/* is append-with-audit",
    },

    // Tier C — six identity-doctrine files
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md"),
      expected: "C",
      why: "PRINCIPAL_IDENTITY.md is propose-only",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/USER/DIGITAL_ASSISTANT/DA_IDENTITY.md"),
      expected: "C",
      why: "DA_IDENTITY.md is propose-only",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/USER/PRINCIPAL/WRITINGSTYLE.md"),
      expected: "C",
      why: "WRITINGSTYLE.md is propose-only",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/USER/DEFINITIONS.md"),
      expected: "C",
      why: "DEFINITIONS.md is propose-only",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/USER/CANONICAL_CONTENT.md"),
      expected: "C",
      why: "CANONICAL_CONTENT.md is propose-only",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/USER/PRINCIPAL/RESUME.md"),
      expected: "C",
      why: "RESUME.md is propose-only",
    },

    // Tier D — default-deny for anything not on a higher list
    {
      path: pathResolve(CLAUDE_ROOT, "settings.json"),
      expected: "D",
      why: "settings.json is untouchable by reviewer",
    },
    {
      path: pathResolve(CLAUDE_ROOT, ".env"),
      expected: "D",
      why: ".env is untouchable by reviewer",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "hooks/StopGates.hook.ts"),
      expected: "D",
      why: "hooks/* is code, untouchable",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "CLAUDE.md"),
      expected: "D",
      why: "CLAUDE.md is code-doctrine, untouchable",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/CONSTITUTION.md"),
      expected: "D",
      why: "CONSTITUTION.md is constitutional, untouchable",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/ALGORITHM/v6.9.0.md"),
      expected: "D",
      why: "Algorithm/* is doctrine, untouchable",
    },
    {
      path: pathResolve(CLAUDE_ROOT, "skills/ISA/SKILL.md"),
      expected: "D",
      why: "skills/* is doctrine, untouchable",
    },
    // ISC-105 — newly-added arbitrary file defaults to Tier D
    {
      path: pathResolve(CLAUDE_ROOT, "LIFEOS/USER/some_brand_new_file_2026.md"),
      expected: "D",
      why: "ISC-105 anti: unknown file defaults to Tier D",
    },
    // Relative path defensive case
    {
      path: "LIFEOS/USER/PRINCIPAL/PRINCIPAL_MEMORY.md",
      expected: "D",
      why: "relative path is always Tier D",
    },
  ];

  let pass = 0;
  let fail = 0;
  for (const c of cases) {
    const got = getTier(c.path);
    const ok = got === c.expected;
    if (ok) {
      pass++;
      console.log(`  ✓ ${c.expected}  ${c.path.replace(CLAUDE_ROOT, "~/.claude")}  — ${c.why}`);
    } else {
      fail++;
      console.error(`  ✗ expected ${c.expected}, got ${got}  ${c.path}  — ${c.why}`);
    }
  }

  console.log(`\n${pass} passed, ${fail} failed (${cases.length} total)`);
  if (fail === 0) {
    console.log("✓ MutationTier smoke test PASSED");
    return 0;
  }
  console.error("✗ MutationTier smoke test FAILED");
  return 1;
}

function main() {
  const cmd = process.argv[2];
  if (cmd === "test") {
    process.exit(smokeTest());
  }
  if (cmd === "classify") {
    const path = process.argv[3];
    if (!path) {
      console.error("Usage: bun MutationTier.ts classify <absolute-path>");
      process.exit(2);
    }
    const t = getTier(path);
    console.log(JSON.stringify({ path, tier: t, label: tierLabel(t) }));
    process.exit(0);
  }
  console.error("Usage: bun MutationTier.ts {test|classify <absolute-path>}");
  process.exit(2);
}

if (import.meta.main) {
  main();
}
