/**
 * @version 1.0.4.46
 */
// containment-zones.ts — release-pipeline zone inventory.
//
// A zone is a named set of path patterns whose contents are allowed to contain
// personal identity, credentials, or infrastructure IDs. Anything outside every
// zone must stay clean per LIFEOS/DOCUMENTATION/Tools/Containment.md.
//
// Consumed by two enforcement points:
//   1. Release pipeline gates in the release tooling (build-time).
//   2. The pre-commit leak scan (LIFEOS/TOOLS/githooks/StagedLeakScan.ts),
//      through system-file-guard-core's evaluateWrite(), which reads
//      CONTAINMENT_ZONES via isContained() to decide whether a staged path is
//      USER (allowed to hold identity) or SYSTEM (must be deny-list clean).
//
// Path patterns are matched relative to CLAUDE_ROOT (the .claude directory
// root, resolved from HOME). `**` means "anywhere under this prefix". A bare
// path means "this exact file or directory (and anything inside it)".

export interface ContainmentZone {
  name: string;
  patterns: readonly string[];
  description: string;
}

export const CONTAINMENT_ZONES: readonly ContainmentZone[] = [
  {
    name: "user-data",
    patterns: ["LIFEOS/USER/**"],
    description: "Principal identity, TELOS, credentials, personal infrastructure, contacts, finances, health, business",
  },
  {
    name: "config-secrets",
    patterns: [
      "settings.json",
      "settings.local.json",
      ".vscode/settings.json",
      ".env",
      ".env.*",
      "LIFEOS/.env",
      "LIFEOS/.env.*",
    ],
    description: "Shell env with API keys, allowed command lists, MCP auth",
  },
  {
    name: "runtime-memory",
    patterns: ["LIFEOS/MEMORY/**"],
    description: "Work sessions, learnings, observability logs, research, raw data, bookmarks, relationship notes",
  },
  {
    name: "private-skills",
    patterns: ["skills/_*/**"],
    description: "Skills with underscore-prefixed names — personal and proprietary",
  },
  {
    name: "install-state",
    patterns: [
      "history.jsonl",
      "Plugins/**",
      "Plugins/installed_plugins.json",
      "Plugins/known_marketplaces.json",
      // public issue #1719, @catchingknives — pattern matching here is
      // case-SENSITIVE (componentMatch uses ===/startsWith/endsWith). macOS
      // hides this because the filesystem is case-insensitive, but Linux
      // harnesses write a lowercase plugins/ and it fell outside every zone.
      // Both spellings are carried: this install's real dir is capital-P, and
      // an extra zone only ever excludes MORE from the public payload.
      "plugins/**",
      "plugins/installed_plugins.json",
      "plugins/known_marketplaces.json",
      "debug/**",
      "debug",
      // Never shipped at release time either: skills/_LIFEOS/Release/public.lock lists exactly the files
      // that ship, and none of these is in it.
      "remote-settings.json",
      "stats-cache.json",
      "stats.json",
      "ids.txt",
      "checkpoint-repos.txt",
      // Claude Code daemon supervisor (v2.1.233+): control.key, roster, dispatch mailbox,
      // the daemon log and the job pin file. Keep this in parity with ROOT_RUNTIME_STATE_DENY and rsync excludes.
      "daemon/**",
      "daemon",
      "daemon.log",
      "jobs/**",
      "jobs",
    ],
    description: "Claude Code runtime install state written by the harness — plugin registry (both Plugins/ and Linux's lowercase plugins/), history, remote-settings.json, and debug/ session transcripts (the debug/latest symlink and per-session .txt dumps; runtime output, never ships)",
  },
  {
    name: "private-infra",
    patterns: [
      "LIFEOS/WORKFLOWS/v1/**",
      "LIFEOS/PULSE/Assistant/state/**",
      "LIFEOS/PULSE/Plans/**",
      "LIFEOS/PULSE/logs/**",
      "LIFEOS/PULSE/state/**",
      // The LIVE out/ (this machine's rendered dashboard state) never ships.
      // The release DOES ship a dashboard bundle at the same path: skills/_LIFEOS/Release/build-dashboard.ts
      // rebuilds it fresh for the payload and the scan reads the rendered HTML for identity.
      // Zone = live tree; rebuild = payload.
      "LIFEOS/PULSE/Observability/out/**",
      "LIFEOS/PULSE/.playwright-cli/**",
      "LIFEOS/PULSE/Bunker/**",
      // Vigil is not zoned: its engine and skill ship, and the install's personal
      // adapters live in LIFEOS/USER/VIGIL/ under user-data (Vigil ISA F14).
      // Watches emit through Vigil and read hyper-local personal sources (utility, roads, city, mentions).
      "LIFEOS/WATCHES/**",
      "LIFEOS/ScheduledTasks/**",
    ],
    description: "Top-level private infrastructure dirs (the Workflows v1 tree, now LIFEOS/WORKFLOWS/v1, left this zone 2026-09-09: the runner, declarative workflow format and example actions are SYSTEM and ship; a user's own worker code stays in LIFEOS/USER/CUSTOMIZATIONS/WORKFLOWS): Assistant runtime state (diary jsonl), planning docs, runtime logs/state, rendered HTML, Bunker app-harness code (personal probe targets + alert email; concept ships via DOCUMENTATION, impl stays private)",
  },
  // Private extension paths are excluded by release classification. Keep their names out of this shipped inventory.
  {
    name: "pre-sanitization-backups",
    patterns: [
      "LIFEOS/Backups/**",
    ],
    description: "Pre-sanitization snapshots of SYSTEM files (e.g. CONSTITUTION pre-restructure copies). Legitimately retain identity literals from before sanitization; never ship publicly. Never in skills/_LIFEOS/Release/public.lock, so never exported — this zone makes DenyListCheck classify them as private-zone rather than real-leak.",
  },
  {
    name: "skill-runtime-data",
    patterns: [
      "skills/*/profile-data/**",
      "skills/*/state/**",
      // The matcher is case-sensitive, so include both lowercase and TitleCase
      // runtime directories. These patterns align DenyListCheck's private-zone
      // classification with the files excluded by public.lock.
      "skills/*/State/**",
      "skills/*/cache/**",
      "skills/*/Cache/**",
      "skills/*/Logs/**",
      "skills/*/.playwright-cli/**",
      "skills/*/.cache/**",
      "skills/*/node_modules/**",
    ],
    description: "Runtime data accumulated under public-named skills — Chrome profiles (Interceptor), per-skill caches, state JSONLs, build artifacts. These directories collect secrets and machine-bound state during normal use and must never ship publicly even though their parent skill is TitleCase (public).",
  },
  {
    name: "security-sdk-runtime",
    patterns: [
      "security/**",
    ],
    description: "Agent SDK runtime state for security skills: generated virtual environments, bootstrap markers, warning state, locks, and logs. Machine-bound artifacts stay out of the release.",
  },
];

// Files outside containment that must still be allowed to embed patterns
// (pattern inspectors, policy docs that describe the patterns, etc.). Keep
// minimal — these are tracked in the living appendix of CONTAINMENT_POLICY.md.
export const PATTERN_ALLOWLIST_FILES: readonly string[] = [
  "hooks/lib/containment-zones.ts",
  "LIFEOS/DOCUMENTATION/Tools/Containment.md",
  "skills/_DAEMON/Tools/SecurityFilter.ts",
  "skills/CreateSkill/Intents/ValidateSkill.md",
  "LIFEOS/TOOLS/SessionHarvester.ts",
  "LIFEOS/TOOLS/gmail.ts",
  // This inventory covers source trees that contain tests and private release
  // tooling. Public installs may omit those files, so their allowlist entries
  // match nothing and the check stays fail-closed.
  // SystemFileGuard test file legitimately embeds deny-list pattern literals
  // as test fixtures — the whole point is verifying the gate catches them.
  "hooks/SystemFileGuard.test.ts",
  // 2026-07-20 — the public install flow embeds the public install URL
  // (the `curl -fsSL <project site>/install.sh` line) BY DESIGN: that domain is
  // the project's public marketing/install site, and these files are the shipped
  // install path + brand-asset doc. Reviewed hit-by-hit before allowlisting;
  // only the install-domain pattern fires in them.
  "skills/LifeOS/SKILL.md",
  "skills/LifeOS/INSTALL.md",
  "skills/LifeOS/install/install.sh",
  // The public repo README (template overlay lands at staging root README.md).
  // Author attribution — blog/social links, contributor credits — is BY DESIGN
  // here and already public in the LifeOS repo on GitHub; the star-history
  // README refresh (2026-07-17) made G2 fire on it. Allowlisting also skips the
  // token sanitizer so the links ship intact.
  "README.md",
  "LIFEOS/DOCUMENTATION/BrandAssets.md",
  // Data file containing the community leaderboard service address (Leaderboard ISA ISC-95).
  "LIFEOS/TOOLS/leaderboard-endpoint.json",
  // Fabric quiz/answer patterns that use standard ML terminology.
  // Allowed past G2.
  "skills/Fabric/Patterns/create_quiz/README.md",
  "skills/Fabric/Patterns/analyze_answers/README.md",
  // These files use pattern literals to define checks or document policy:
  //   - DocsPublicAudit.ts defines the patterns it audits (maintainer-side, not shipped; the entry is inert on an install)
  //   - CLAUDE.md (live): the release ships no CLAUDE.md (Release ISA ISC-48), so the live form never
  //     reaches a public install.
  // NOTE (Phase G.6, 2026-05-25 after Forge iter-5): `LIFEOS/TOOLS/LifeosUpgrade.ts`
  // and `LIFEOS/PULSE/Tools/ReleaseAudit.ts` were REMOVED from this allowlist.
  // LifeosUpgrade.ts now uses a generic marker comment instead of the previous
  // principal-bound repo-name literal; ReleaseAudit.ts now loads its prohibited
  // strings from a USER-zone config file at runtime (never ships publicly).
  // Allowlist became an escape hatch hiding real bare-token leaks — fixed at
  // the source instead.
  "LIFEOS/TOOLS/DocsPublicAudit.ts", // maintainer-side, not shipped
  "CLAUDE.md",
];

// Component-wise glob match. Handles `*` within a single path segment and
// `**` as a terminal wildcard meaning "any remaining components, including zero".
function componentMatch(component: string, glob: string): boolean {
  if (glob === "*") return true;
  if (!glob.includes("*")) return component === glob;
  const parts = glob.split("*");
  if (!component.startsWith(parts[0])) return false;
  let cursor = parts[0].length;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const idx = component.indexOf(parts[i], cursor);
    if (idx < 0) return false;
    cursor = idx + parts[i].length;
  }
  const tail = parts[parts.length - 1];
  if (tail === "") return true;
  return component.endsWith(tail) && component.length >= cursor + tail.length;
}

export function matchesPattern(relPath: string, pattern: string): boolean {
  const patternParts = pattern.split("/");
  const pathParts = relPath === "" ? [] : relPath.split("/");
  let pi = 0;
  let i = 0;
  while (pi < patternParts.length) {
    const pp = patternParts[pi];
    // public issue #1869, @garthsch — `**` is TERMINAL-only. A bare `return true`
    // here made a leading or mid-pattern `**` match every path, failing isContained()
    // open for every consumer. Terminal `**` behavior is unchanged.
    if (pp === "**") return pi === patternParts.length - 1;
    if (i >= pathParts.length) return false;
    if (!componentMatch(pathParts[i], pp)) return false;
    pi += 1;
    i += 1;
  }
  return i === pathParts.length;
}

// A path's anchor and its components, "." dropped and ".." folded; null when ".." climbs above the
// anchor. Windows-shaped paths ("C:\\x", "c:/x", "\\\\host\\share") split on both separators and
// compare case-insensitively (NTFS); every other path splits on "/" only, as before. Import-free on
// purpose: this file is one of the pure cores (FUNCTIONHOOKS ISA), so it cannot use node:path, and
// the Windows spelling rules below are the same ones portable-path.ts canonicalPath applies
// (portable-path.test.ts holds the two to one table of spellings).
function pathParts(p: string, windows: boolean): { anchor: string; parts: string[] } | null {
  let anchor = "";
  let rest = p;
  let verbatim = false;
  if (windows) {
    rest = p.replace(/\//g, "\\");
    // `\\?\C:\x`, `\??\C:\x`, `\\.\C:\x` and `\\?\UNC\srv\share\x` name the same file as `C:\x` and
    // `\\srv\share\x` (public PR #2575, @JuckZ). A volume, device or pipe path names no file location,
    // and `.`, `..` or an empty component after a prefix is a literal name or an unknown climb: null.
    const prefix = /^(?:\\\\[?.]\\|\\\?\?\\)/.exec(rest)?.[0];
    if (prefix) {
      verbatim = prefix !== "\\\\.\\";
      rest = rest.slice(prefix.length);
      if (/^UNC\\/i.test(rest)) rest = "\\" + rest.slice(3);
      else if (!/^[A-Za-z]:\\/.test(rest)) return null;
      const literal = rest.replace(/^(?:[A-Za-z]:|\\)\\/, "").split("\\");
      if (literal.some((c, i) => c === "." || c === ".." || (c === "" && i < literal.length - 1))) return null;
    }
    const drive = /^([A-Za-z]:)\\/.exec(rest);
    if (drive) { anchor = drive[1].toLowerCase() + "\\"; rest = rest.slice(drive[0].length); }
    else if (rest.startsWith("\\\\")) { anchor = "\\\\"; rest = rest.slice(2); }
    else if (rest.startsWith("\\")) { anchor = "\\"; rest = rest.slice(1); }
  } else if (p.startsWith("/")) {
    anchor = "/";
  }
  const parts: string[] = [];
  for (const c of rest.split(windows ? "\\" : "/")) {
    if (c === "" || c === ".") continue;
    if (c === "..") { if (parts.length === 0) return null; parts.pop(); continue; }
    parts.push(c);
  }
  if (windows) {
    // A stream suffix names the file it lives in (`x::$DATA` is `x`), and Win32 drops trailing dots
    // and spaces from the last component; on a directory component, or under `\\?\`, either is a
    // spelling with no certain meaning.
    for (let i = 0; i < parts.length; i++) {
      const last = i === parts.length - 1;
      let c = parts[i];
      const colon = c.indexOf(":");
      if (colon >= 0) { if (!last) return null; c = c.slice(0, colon); }
      const bare = c.replace(/[. ]+$/, "");
      if (bare === "" || (bare !== c && (verbatim || !last))) return null;
      parts[i] = bare;
    }
  }
  return { anchor, parts };
}

// Normalize an absolute path to the path relative to CLAUDE_ROOT, "/"-separated on every platform.
// Returns the input unchanged if it does not live under CLAUDE_ROOT. A path test, not a string test
// (public PR #2573, @JuckZ): `root + "/"` never prefixed a Windows path, so no zone ever applied
// there; `..` is folded first, so `<root>/LIFEOS/USER/../../x` is no longer keyed into the USER zone;
// and an empty root holds nothing (`"" + "/"` prefixed every absolute path).
export function relativeToClaudeRoot(absolutePath: string, claudeRoot: string): string {
  if (!absolutePath || !claudeRoot) return absolutePath;
  if (absolutePath === claudeRoot) return "";
  // Windows only for a drive-letter or backslash UNC root; a POSIX root (even "//x") keeps the "/"-only split.
  const windows = /^([A-Za-z]:[\\/]|\\\\)/.test(claudeRoot);
  const root = pathParts(claudeRoot, windows);
  const path = pathParts(absolutePath, windows);
  if (!root || !path || root.anchor !== path.anchor || path.parts.length < root.parts.length) return absolutePath;
  const same = (a: string, b: string): boolean => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
  for (let i = 0; i < root.parts.length; i++) if (!same(root.parts[i], path.parts[i])) return absolutePath;
  return path.parts.slice(root.parts.length).join("/");
}

// Predicate: is this path inside any configured containment zone?
export function isContained(absolutePath: string, claudeRoot: string): boolean {
  const rel = relativeToClaudeRoot(absolutePath, claudeRoot);
  for (const zone of CONTAINMENT_ZONES) {
    for (const pattern of zone.patterns) {
      if (matchesPattern(rel, pattern)) return true;
    }
  }
  return false;
}

// Predicate: is this relative path in the pattern-embedding allowlist?
export function isPatternAllowlisted(relativePath: string): boolean {
  return PATTERN_ALLOWLIST_FILES.includes(relativePath);
}
