#!/usr/bin/env bun
/**
 * CodeDataBoundary.ts — the one general gate between code and the principal's data.
 *
 * Rule: a code directory holds only what git tracks or a build regenerates, and what
 * git tracks there carries no private fact. Everything else that turns up in a code
 * directory — a photo, a state file, a screenshot, an eval log, a lifelog dump — is
 * data in the wrong place. That is exactly what release cuts kept picking up:
 * gitignored files in code directories reached a cut, and every git-based sweep was
 * blind to them.
 *
 * Nothing in here names a past offender. The gate is general in what it scans and
 * explicit only in its artifact classes and a visible runtime-debt registry.
 *
 * Checks:
 *   untracked-in-code   every file under a code root is git-tracked, an ARTIFACT class
 *                       (node_modules, dist, lockfiles …), or in a declared RUNTIME_DEBT
 *                       dir (counted and printed, never hidden). Untracked SOURCE files
 *                       (.ts/.md/.sh …) are work in flight and report as info.
 *   identity-in-code    tracked code text carries none of the identity terms derived at
 *                       run time from the identity files. Two tiers, decided by data:
 *                         private  — street, phone, ZIP, household and contact names,
 *                                    anything the release sanitizer does NOT rewrite → blocks
 *                         public   — a term the release sanitizer (the release
 *                                    rewrite map) rewrites on every cut → info
 *                       A public repo slug (`handle/repo`) is a product fact and allowed.
 *                       Containment-allowlisted files are exempt; tests report as info.
 *   home-path-in-code   no absolute `/Users/<login>/` in tracked code outside tests.
 *   symlink-in-code     every symlink under a code root is inventoried; one whose real target escapes the repo root
 *                       (and the LIFEOS/USER, LIFEOS/MEMORY data trees) blocks (dangling ones are judged by where they would point).
 *
 * Usage:  bun LIFEOS/TOOLS/CodeDataBoundary.ts [--root <dir>] [--json] [--verbose] [--identity-file <md>]
 * Exit:   0 clean · 1 blocking findings · 2 scan error
 *         A directory that cannot be listed, or a tracked text file that cannot be read, is a
 *         coverage gap (Report.unreadable): the scan is INCOMPLETE and exits 2 even when nothing
 *         blocking turned up, because every in-scope path must be read for a complete scan.
 *         The paths go to stderr, where IntegrityCheck reads a scan error.
 * Wired into: IntegrityCheck (/ic, blocking). Release cuts export from git objects, so
 * untracked files never reach the payload.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { getClaudeDir, lifeosPath, snapshotOf } from "./Paths.ts";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { confinedPath } from "./lib/Boundary";
import { isOutOfScope } from "./lib/CheckScope";
import { PATTERN_ALLOWLIST_FILES } from "../../hooks/lib/containment-zones";

/**
 * The roles a private integration skill can fill. Which skill directory fills each role is this install's own fact,
 * so it lives in USER config (privateSkillsConfigPath), never here: a fresh install has no such file and every role
 * is empty. The empty string means no skill fills the role; a reader checks for it before building a path.
 */
export const PRIVATE_SKILL_ROLES = [
  "calendar", "cfo", "communication", "contacts", "energy", "home", "inbox", "lifelog", "localintelligence", "network", "prioritize", "social", "video",
] as const;
export type PrivateSkillRole = (typeof PRIVATE_SKILL_ROLES)[number];

/** USER config: one JSON object, role → skill directory name under skills/ (e.g. {"calendar": "MyCalendar"}). */
export const privateSkillsConfigPath = (): string => lifeosPath("USER", "CONFIG", "private-skills.json");
const SKILL_DIR_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
const privateSkillEnvKey = (role: PrivateSkillRole): string => `LIFEOS_PRIVATE_SKILL_${role.toUpperCase()}`;

/**
 * Each role's skill directory name: LIFEOS_PRIVATE_SKILL_<ROLE> when set, else the USER config's entry, else "".
 * A config that is not a JSON object, names a role that does not exist, or gives a value that is not a plain
 * directory name throws with the path and the problem; a missing file is a fresh install and reads as all empty.
 */
export function loadPrivateSkillNames(configPath: string = privateSkillsConfigPath(), env: Record<string, string | undefined> = process.env): Record<PrivateSkillRole, string> {
  let configured: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(configPath, "utf8")); } catch (e) { throw new Error(`${configPath}: not valid JSON (${e instanceof Error ? e.message : String(e)})`); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${configPath}: must be a JSON object of role to skill directory name`);
    configured = parsed as Record<string, unknown>;
    const unknownRoles = Object.keys(configured).filter((k) => !(PRIVATE_SKILL_ROLES as readonly string[]).includes(k));
    if (unknownRoles.length) throw new Error(`${configPath}: unknown role ${unknownRoles.join(", ")} (roles: ${PRIVATE_SKILL_ROLES.join(", ")})`);
  }
  const out = {} as Record<PrivateSkillRole, string>;
  for (const role of PRIVATE_SKILL_ROLES) {
    const fromEnv = env[privateSkillEnvKey(role)];
    const value = fromEnv ?? configured[role] ?? "";
    if (typeof value !== "string" || (value !== "" && !SKILL_DIR_NAME.test(value))) {
      throw new Error(`${fromEnv !== undefined ? privateSkillEnvKey(role) : configPath + " (" + role + ")"}: ${JSON.stringify(value)} is not a skill directory name`);
    }
    out[role] = value;
  }
  return out;
}

/**
 * This install's private skill directory names. "" = no skill fills that role. Each read goes back to the environment
 * and the USER config, so a config edit (or a test's own setting) holds without reloading the module.
 */
export const PRIVATE_SKILL_NAMES: Readonly<Record<PrivateSkillRole, string>> = Object.freeze(
  Object.defineProperties({} as Record<PrivateSkillRole, string>, Object.fromEntries(
    PRIVATE_SKILL_ROLES.map((role) => [role, { enumerable: true, get: (): string => loadPrivateSkillNames()[role] }]),
  )),
);

export type Check = "untracked-in-code" | "identity-in-code" | "home-path-in-code" | "symlink-in-code";
export type Finding = { check: Check; file: string; detail: string; info?: boolean };
/** `unreadable`: root-relative paths the scan could not list or read; non-empty means the scan is incomplete. */
export type Report = { findings: Finding[]; declaredRuntime: number; scanned: number; terms: { private: { length: number }; public: { length: number } }; unreadable: Unreadable[] };
export type Unreadable = { path: string; reason: string };

/** Code roots: everything the release ships from. USER and MEMORY are data by definition. */
export const CODE_ROOTS = ["skills", "hooks", "agents", "commands", "LIFEOS"] as const;
/** Directories directly under a code root that are not the install's own code. The installer payload, synced and trash trees
 *  (Claude Code's trash folder under skills/ holds a retired synced skill, public issue #3220) come from the shared /ic scope list, lib/CheckScope.ts
 *  (public issue #3298); a stray `.trash` deeper down is still data this gate should see. */
const SKIP_UNDER_ROOT: Readonly<Record<string, ReadonlySet<string>>> = {
  LIFEOS: new Set(["USER", "MEMORY", "LIFEOS_RELEASES"]),
};

/** Build/cache output a tool regenerates. Classes, not paths. */
const ARTIFACT_DIRS = new Set(["node_modules", "dist", "out", "build", "release", "stage", ".next", ".cache", ".cursor", "__pycache__", "coverage", ".wrangler", ".cloudflare", ".venv", "synced"]);  // synced: harness-synced payloads (claude.ai sync), vendor-owned
const ARTIFACT_BASENAMES = new Set(["bun.lock", "package-lock.json", ".DS_Store", ".metadata_never_index"]);
const ARTIFACT_SUFFIXES = [".tsbuildinfo", ".pid"];
/** Source extensions: an untracked one is uncommitted work, not data. */
const SOURCE_EXT = new Set([".ts", ".tsx", ".js", ".mjs", ".sh", ".md", ".template", ".yaml", ".yml", ".toml", ".css", ".html"]);

/**
 * Runtime state still written inside code directories. Each entry is relocation debt:
 * the gate counts and prints it every run so it never disappears from view, and a new
 * runtime dir cannot be added here without a reason that names where it should move.
 */
export const RUNTIME_DEBT: ReadonlyArray<{ prefix: string; reason: string }> = [
  { prefix: "LIFEOS/PULSE/state/", reason: "Pulse daemon state; readers across TOOLS and PULSE — move to LIFEOS/MEMORY/STATE/pulse/" },
  { prefix: "LIFEOS/PULSE/logs/", reason: "launchd stdout/stderr; plists pin the path — move to ~/.local/state/lifeos/" },
  { prefix: "LIFEOS/PULSE/Performance/", reason: "aggregator state next to its code — move to LIFEOS/MEMORY/STATE/" },
  { prefix: "LIFEOS/PULSE/Desktop/assets/", reason: "Desktop build.ts output (icons, font copies) — build into dist/ instead" },
  { prefix: "LIFEOS/PULSE/MenuBar/icon", reason: "MenuBar build input copied from the brand path — build into build/ instead" },
  { prefix: "LIFEOS/TOOLS/.cache/", reason: "tool cache — move to ~/.cache/lifeos/" },
];
/** Eval run logs live beside their suite by design (suite-bearing skills keep their grade logs). */
const DESIGNED_DATA_DIR_RE = /(^|\/)Evals\/results\//;

const HOME = homedir();
const LOGIN = basename(HOME);

const reasonOf = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.message : String(e));

/** Every file under `dir`; a directory that cannot be listed goes to `gaps`, never silently dropped. */
/** A snapshot's root and the install it stands for (Paths.snapshotOf), so a link to the install's own path reads in place. */
type Mirror = { root: string; install: string } | null;

/**
 * In a snapshot, a link whose real target is the install's same path is that path in place: the snapshot carries the
 * install's ignored machine state as links, and the walk must see what the install's own walk would see.
 */
function inPlace(p: string, mirror: Mirror): "dir" | "file" | null {
  if (!mirror) return null;
  try {
    if (realpathSync(p) !== join(mirror.install, relative(mirror.root, p))) return null;
    return statSync(p).isDirectory() ? "dir" : "file";
  } catch { return null; }
}

/** `scopeRoot`: the root the shared /ic scope list is relative to; a path on it is neither walked nor inventoried. */
function walk(dir: string, out: string[], gaps: Unreadable[], links: string[] = [], mirror: Mirror = null, scopeRoot: string | null = null): string[] {
  let entries: import("node:fs").Dirent[];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch (e) { gaps.push({ path: dir, reason: reasonOf(e) }); return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (scopeRoot !== null && isOutOfScope(relative(scopeRoot, p))) continue;
    // A symlink is never followed (its content is not scanned here) but never skipped silently either: every one is
    // inventoried so run() can validate where it points, artifact-named ones included. The artifact exclusion only
    // stops the walk descending into a real build directory; a link named node_modules can point anywhere.
    const kind = e.isSymbolicLink() ? inPlace(p, mirror) : e.isDirectory() ? "dir" : e.isFile() ? "file" : null;
    if (e.isSymbolicLink() && !kind) { links.push(p); continue; }
    // A Cargo crate's target/ is its build output, the same as dist/ for a bundle; so is an Xcode project that
    // xcodegen builds from a project.yml beside it (LIFEOS/LOCATION/ios, RC 9.3.199.0 re-cut).
    if (kind === "dir") { if (!ARTIFACT_DIRS.has(e.name) && e.name !== ".git" && !(e.name === "target" && existsSync(join(dir, "Cargo.toml"))) && !(e.name.endsWith(".xcodeproj") && existsSync(join(dir, "project.yml")))) walk(p, out, gaps, links, mirror, scopeRoot); }
    else if (kind === "file") out.push(p);
  }
  return out;
}

/**
 * Validate one inventoried symlink. Confined = its real target is inside the repo root, or inside the data tree the
 * code is designed to point at (LIFEOS/USER, LIFEOS/MEMORY) -> info. A target that escapes both is a blocking
 * finding; a dangling link cannot be checked at all, so it is a coverage gap.
 */
export function checkSymlink(root: string, rel: string, gaps: Unreadable[]): Finding | null {
  // In an RC snapshot the repo root it stands for is the install (Paths.snapshotOf), so a link the install keeps
  // inside its own root (LIFEOS/.env -> ../.env) stays confined when the snapshot follows it there.
  const install = snapshotOf();
  const rootReal = realpathSync(root);
  const within = (p: string, base: string) => p === base || p.startsWith(base + sep) || (base === rootReal && install !== null && (p === install || p.startsWith(install + sep)));
  const dataTrees = ["LIFEOS/USER", "LIFEOS/MEMORY"].map((d) => { try { return realpathSync(join(root, d)); } catch { return join(rootReal, d); } });
  let real: string;
  try { real = realpathSync(join(root, rel)); } catch (e) {
    // Only a missing target is dangling (S083). A loop, a permission error or anything else means the real target
    // could not be established, and the lexical target says nothing about where the link really leads: a gap.
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") { gaps.push({ path: rel, reason: `symlink target could not be resolved (${reasonOf(e)})` }); return null; }
    // Dangling: nothing to scan, but where it WOULD point still has to be confined. Judged physically through the shared
    // Boundary walk (S083 review), never lexically: `../bridge/missing` with `bridge` a link out of the repo lands
    // outside even though its folded text stays inside. The link text is joined as written, so every `..` applies
    // after the link before it is followed.
    let linkText: string;
    try { linkText = readlinkSync(join(root, rel)); } catch (e2) { gaps.push({ path: rel, reason: `symlink unreadable (${reasonOf(e2)})` }); return null; }
    const wouldBe = isAbsolute(linkText) ? linkText : `${dirname(join(rootReal, rel))}${sep}${linkText}`;
    const landing = confinedPath(sep, wouldBe);
    if (landing === null) { gaps.push({ path: rel, reason: `dangling symlink whose destination cannot be established (${linkText}: .. past a missing directory, a loop or an unreadable component)` }); return null; }
    if (within(landing, rootReal) || dataTrees.some((d) => within(landing, d))) return { check: "symlink-in-code", file: rel, detail: `dangling symlink to ${within(landing, rootReal) ? relative(rootReal, landing) || landing : landing} (confined, nothing to scan)`, info: true };
    return { check: "symlink-in-code", file: rel, detail: `dangling symlink escapes the repo root to ${landing} (${reasonOf(e)})` };
  }
  if (within(real, rootReal) || dataTrees.some((d) => within(real, d))) return { check: "symlink-in-code", file: rel, detail: `symlink to ${within(real, rootReal) ? relative(rootReal, real) : "the data tree"} (confined)`, info: true };
  return { check: "symlink-in-code", file: rel, detail: `symlink escapes the repo root to ${real} — its content is outside every scan; replace it with a tracked file or point it at LIFEOS/USER` };
}

function isArtifact(rel: string): boolean {
  const base = basename(rel);
  if (ARTIFACT_BASENAMES.has(base) || ARTIFACT_SUFFIXES.some((s) => base.endsWith(s))) return true;
  // The harness lays each mod's build declarations in <plugin>/.claude-plugin/types/ under its own `*` .gitignore.
  return rel.split("/").some((seg) => ARTIFACT_DIRS.has(seg)) || rel.includes(".claude-plugin/types/");
}

function codeFiles(root: string, gaps: Unreadable[], symlinks: string[] = []): string[] {
  const files: string[] = [];
  const links: string[] = [];
  const dirGaps: Unreadable[] = [];
  const install = snapshotOf();
  const mirror: Mirror = install ? { root, install } : null;
  for (const r of CODE_ROOTS) {
    const dir = join(root, r);
    // lstat, not existsSync: a code root that is itself a symlink (dangling or not) is inventoried and validated
    // by checkSymlink, never walked through as if it were the repo's own tree.
    let st: import("node:fs").Stats;
    try { st = lstatSync(dir); } catch (e) { if ((e as NodeJS.ErrnoException)?.code === "ENOENT") continue; dirGaps.push({ path: dir, reason: reasonOf(e) }); continue; }
    if (st.isSymbolicLink()) { links.push(dir); continue; }
    if (!st.isDirectory()) { dirGaps.push({ path: dir, reason: "code root is not a directory" }); continue; }
    const skipUnder = SKIP_UNDER_ROOT[r];
    if (skipUnder) {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (skipUnder.has(e.name)) continue;
        const p = join(dir, e.name);
        const kind = e.isSymbolicLink() ? inPlace(p, mirror) : e.isDirectory() ? "dir" : e.isFile() ? "file" : null;
        if (e.isSymbolicLink() && !kind) { links.push(p); continue; }
        if (kind === "dir") walk(p, files, dirGaps, links, mirror, root); else if (kind === "file") files.push(p);
      }
    } else walk(dir, files, dirGaps, links, mirror, root);
  }
  for (const g of dirGaps) gaps.push({ path: relative(root, g.path), reason: g.reason });
  for (const l of links) symlinks.push(relative(root, l));
  return files.map((f) => relative(root, f));
}

function tracked(root: string): Set<string> {
  const out = execFileSync("git", ["-C", root, "ls-files", "-z", ...CODE_ROOTS], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return new Set(out.split("\0").filter(Boolean));
}

// ── identity terms, derived at run time ─────────────────────────────────────
const BULLET = /^- \*\*([A-Za-z /]+):\*\*\s*(.+)$/;
const STREET_RE = /\b(st|ave|blvd|rd|dr|ct|ln|way|pl|cir)\b\.?/i;

/**
 * Pull identity terms out of the identity files. Only the Quick Reference bullet
 * shapes are read; prose is never mined, so a stray sentence cannot become a term.
 */
/** `consented` is the part of `public` that is public by the person's consent (credited contributors), not by a sanitizer rewrite. */
export type Terms = { private: string[]; public: string[]; consented?: string[] };
export function identityTerms(opts: { principalIdentity?: string; contacts?: string; daName?: string }): Terms {
  const priv = new Set<string>(), pub = new Set<string>(), consented = new Set<string>();
  const add = (t: string | undefined) => { const v = (t ?? "").trim(); if (v.length >= 4) priv.add(v); };
  // Public by nature: names, online handles, the DA name. The release sanitizer rewrites these on every cut.
  const addPublic = (t: string | undefined) => { const v = (t ?? "").trim(); if (v.length >= 3) pub.add(v); };
  for (const line of (opts.principalIdentity ?? "").split("\n")) {
    const m = line.match(BULLET); if (!m) continue;
    const key = m[1]!.toLowerCase(), val = m[2]!;
    if (key === "name") { const full = val.replace(/\s*\(.*$/, "").trim(); addPublic(full); const parts = full.split(/\s+/); if (parts.length > 1) addPublic(parts[parts.length - 1]); }
    if (key === "home" || key === "hometown") {
      for (const seg of val.split(",")) { const s = seg.replace(/\(.*?\)/g, "").replace(/\bZIP\b/i, "").trim(); if (/\d/.test(s) && STREET_RE.test(s)) add(s); }
      for (const zip of val.match(/\b\d{5}\b/g) ?? []) add(zip);
    }
    if (key === "phone") { add(val.trim()); add(val.replace(/\D/g, "")); }
    if (/^(youtube|x|linkedin|github|instagram|bluesky|mastodon)$/.test(key)) { for (const h of val.match(/@[A-Za-z0-9_.-]+|linkedin\.com\/in\/[A-Za-z0-9_-]+/g) ?? []) addPublic(h.replace(/^linkedin\.com\/in\//, "").replace(/^@/, "")); }
    if (key === "household" || key === "relationship") {
      // `Nickname (Legal Name)` and `Name ("Nickname")` — the two shapes those bullets use.
      for (const m2 of val.matchAll(/\b([A-Z][a-z]{2,})\s*\(("?)([^)"]+)\2\)/g)) { add(m2[1]); add(m2[3]); }
    }
  }
  for (const line of (opts.contacts ?? "").split("\n")) {
    const m = line.match(/^- \*\*([^*\]]+?)\*\*\s*(\[[^\]]*\])?/); if (!m) continue;
    const name = m[1]!.replace(/\(.*?\)/g, "").trim();
    if (name.split(/\s+/).length < 2) continue;
    // A contact whose role tag says Contributor is credited publicly by consent (release README credits).
    if (/contributor/i.test(m[2] ?? "")) { addPublic(name); consented.add(name); } else add(name);
  }
  addPublic(opts.daName);
  for (const t of pub) priv.delete(t);
  return { private: [...priv], public: [...pub], consented: [...consented].filter((t) => pub.has(t)) };
}

/**
 * Needles the release sanitizer rewrites. The map lives in the release-rewrites file (LIFEOS_RELEASE_REWRITES, else
 * LIFEOS/USER/SECURITY/release-rewrites.json, the same file the release export reads), parsed as data. Nothing is executed.
 */
const rewritesFile = (root: string) => process.env.LIFEOS_RELEASE_REWRITES || join(root, "LIFEOS", "USER", "SECURITY", "release-rewrites.json");
export function sanitizedNeedles(root: string): Set<string> {
  const out = new Set<string>();
  const rewrites = rewritesFile(root);
  try {
    const tokens = (JSON.parse(readFileSync(rewrites, "utf8")) as { tokens?: unknown }).tokens;
    if (Array.isArray(tokens)) for (const t of tokens) { const n = (t as { needle?: unknown } | null)?.needle; if (typeof n === "string" && n) out.add(n); }
  } catch { /* no rewrites file: no needle is known to be rewritten */ }
  return out;
}

/** Cuts every sanitizer needle (case-insensitive, longest first) out of a text, to see what the rewrite would leave behind. */
function needleStripper(root: string): (text: string) => string {
  const needles = [...sanitizedNeedles(root)].sort((a, b) => b.length - a.length);
  if (!needles.length) return (text) => text;
  const re = new RegExp(needles.map(escape).join("|"), "gi");
  return (text) => text.replace(re, " ");
}

function loadTerms(root: string, identityFile: string | undefined, gaps: Unreadable[]): Terms {
  // The identity source is required input: a missing explicit --identity-file, or a missing default
  // PRINCIPAL_IDENTITY.md, would otherwise turn identity matching off while the scan still reported clean.
  const identitySource = identityFile ?? join(root, "LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md");
  if (!existsSync(identitySource)) gaps.push({ path: identityFile ? identitySource : relative(root, identitySource), reason: identityFile ? "identity file missing (explicit --identity-file)" : "ENOENT: principal identity missing, identity matching is off" });
  const read = (p: string) => {
    if (!existsSync(p)) return "";
    try { return readFileSync(p, "utf8"); } catch (e) { gaps.push({ path: p, reason: reasonOf(e) }); return ""; }
  };
  let daName: string | undefined;
  if (!identityFile) { try { daName = (require("../../hooks/lib/identity.ts") as { getDAName: () => string }).getDAName(); } catch { /* no identity module */ } }
  const all = identityTerms({
    principalIdentity: identityFile ? read(identityFile) : read(join(root, "LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md")) + "\n" + read(join(root, "LIFEOS/USER/PRINCIPAL/PRINCIPAL_PRIVATE.md")),
    contacts: read(join(root, "LIFEOS/USER/CONTACTS.md")),
    daName,
  });
  // A private-by-source term the release sanitizer already rewrites drops to the public tier. A public-by-source term
  // (name, handle, DA name) stays there only as long as run() finds the sanitizer really rewrites every place it sits.
  const needles = [...sanitizedNeedles(root)].map((n) => n.toLowerCase());
  const isSanitized = (t: string) => needles.includes(t.toLowerCase());
  return { private: all.private.filter((t) => !isSanitized(t)), public: [...all.public, ...all.private.filter(isSanitized)], consented: all.consented ?? [] };
}

const TEXT_EXT = new Set([".ts", ".tsx", ".js", ".mjs", ".sh", ".md", ".json", ".yaml", ".yml", ".toml", ".txt", ".html", ".css", ".ps1", ".plist", ".template"]);
const isTest = (rel: string) => /\.test\.tsx?$|\/tests?\/|\/Fixtures\//i.test(rel);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whole-token match; `handle/repo` (a public slug) and `x.com/handle` are product facts, not identity leaks. */
const termRegex = (t: string) => new RegExp(`(?<![A-Za-z0-9_/.-])${escape(t)}(?![A-Za-z0-9_-]|\\s*/)`);

/**
 * The files the release ships, from the maintainer's public.lock (written by the release classify step), or null
 * where no lock exists. A public term left standing blocks only in a file that ships; with no lock every file
 * is treated as shipping.
 */
export function shippedSet(root: string): Set<string> | null {
  const lock = join(root, "skills", "_LIFEOS", "Release", "public.lock");
  if (!existsSync(lock)) return null;
  return new Set(readFileSync(lock, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));
}

export function run(root: string, opts: { identityFile?: string } = {}): Report {
  const findings: Finding[] = [];
  const unreadable: Unreadable[] = [];
  const symlinks: string[] = [];
  const files = codeFiles(root, unreadable, symlinks);
  const known = tracked(root);
  let declaredRuntime = 0;
  for (const rel of symlinks) { const f = checkSymlink(root, rel, unreadable); if (f) findings.push(f); }

  for (const rel of files) {
    if (known.has(rel) || isArtifact(rel) || DESIGNED_DATA_DIR_RE.test(rel)) continue;
    if (RUNTIME_DEBT.some((d) => rel.startsWith(d.prefix))) { declaredRuntime++; continue; }
    if (SOURCE_EXT.has(extname(rel))) { findings.push({ check: "untracked-in-code", file: rel, detail: "uncommitted source file", info: true }); continue; }
    findings.push({ check: "untracked-in-code", file: rel, detail: "not tracked by git and not build output — data living in a code directory; move it under LIFEOS/USER or LIFEOS/MEMORY (or, if a build makes it, build it into dist/)" });
  }

  const shipped = shippedSet(root);
  // Neither the release lock nor the rewrites file: a user install that cuts no release, so an unrewritten public term
  // there has no release to ship in and only informs. Private terms still block. (public issue #2741, @Luo0oo)
  const noRelease = !shipped && !existsSync(rewritesFile(root));
  const terms = loadTerms(root, opts.identityFile, unreadable);
  const consented = new Set(terms.consented ?? []);
  const stripNeedles = needleStripper(root);
  const allow = new Set(PATTERN_ALLOWLIST_FILES);
  const privateRes = terms.private.map((t) => ({ t, re: termRegex(t) }));
  const publicRes = terms.public.map((t) => ({ t, re: termRegex(t) }));
  const homeRe = new RegExp(`/Users/${escape(LOGIN)}/`);
  // Skip the regex when the literal substring is absent.
  const hit = (text: string, list: typeof privateRes) => { for (const { t, re } of list) if (text.includes(t) && re.test(text)) return { t, line: text.split("\n").findIndex((l) => re.test(l)) + 1 }; return null; };
  for (const rel of files) {
    if (!known.has(rel) || !TEXT_EXT.has(extname(rel)) || allow.has(rel)) continue;
    let text: string;
    try { text = readFileSync(join(root, rel), "utf8"); } catch (e) { unreadable.push({ path: rel, reason: reasonOf(e) }); continue; }
    const test = isTest(rel);
    const where = test ? "a test fixture" : "code";
    if (homeRe.test(text)) findings.push({ check: "home-path-in-code", file: rel, detail: `absolute home path in ${where} — use ~ / $HOME / CLAUDE_CONFIG_DIR`, info: test });
    const priv = hit(text, privateRes);
    if (priv) { findings.push({ check: "identity-in-code", file: `${rel}:${priv.line}`, detail: `private identity term in ${where} — identity belongs in LIFEOS/USER, read at run time`, info: test }); continue; }
    // A public term is safe only where the release sanitizer rewrites it: once every needle the sanitizer carries is
    // cut out of the text, a term still standing ships in the release, so it blocks like a private one. Credited
    // contributors are public by consent. Nothing here trusts a term merely for being derived as public.
    let infoLine: number | null = null, residualText: string | null = null;
    for (const { t, re } of publicRes) {
      if (!text.includes(t) || !re.test(text)) continue;
      const line = text.split("\n").findIndex((l) => re.test(l)) + 1;
      if (!consented.has(t)) {
        residualText ??= stripNeedles(text);
        if (re.test(residualText) && !noRelease && (!shipped || shipped.has(rel))) {
          const at = text.split("\n").findIndex((l) => re.test(stripNeedles(l))) + 1;
          findings.push({ check: "identity-in-code", file: `${rel}:${at || line}`, detail: `identity term in ${where} is not rewritten by the release sanitizer (no matching needle in the release-rewrites file) — it would ship; identity belongs in LIFEOS/USER, read at run time`, info: test });
          infoLine = null; break;
        }
      }
      infoLine ??= line;
    }
    if (infoLine !== null) findings.push({ check: "identity-in-code", file: `${rel}:${infoLine}`, detail: `public identity term in ${where} — ${noRelease ? "no release lock or rewrites file here, so nothing ships" : "rewritten by the release sanitizer"}; prefer getPrincipalName()/getDAName()`, info: true });
  }
  // Preserve the count fields used by IntegrityCheck without exposing the inventory.
  return { findings, declaredRuntime, scanned: files.length, terms: { private: { length: terms.private.length }, public: { length: terms.public.length } }, unreadable };
}

/** 2 when any path went unread (coverage gap), else 1 on a blocking finding, else 0. */
export function exitCodeFor(report: Report): 0 | 1 | 2 {
  if (report.unreadable.length) return 2;
  return report.findings.some((f) => !f.info) ? 1 : 0;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const root = arg("--root") ?? getClaudeDir();
  let report: Report;
  try { report = run(root, { identityFile: arg("--identity-file") }); }
  catch (e) { console.error(`CodeDataBoundary: scan error — ${e instanceof Error ? e.message : String(e)}`); process.exit(2); }
  const blocking = report.findings.filter((f) => !f.info);
  const info = report.findings.filter((f) => f.info);
  const code = exitCodeFor(report);
  // Coverage gaps go to stderr in both modes: IntegrityCheck reads exit 2 plus stderr as a scan error.
  if (report.unreadable.length) {
    console.error(`CodeDataBoundary: scan INCOMPLETE — ${report.unreadable.length} path(s) could not be read, so the result cannot be called clean:`);
    for (const u of report.unreadable.slice(0, 20)) console.error(`  ${u.path} (${u.reason})`);
    if (report.unreadable.length > 20) console.error(`  … +${report.unreadable.length - 20} more (see --json)`);
  }
  if (argv.includes("--json")) { console.log(JSON.stringify({ ...report, blocking: blocking.length }, null, 2)); process.exit(code); }
  console.log(`CodeDataBoundary — ${report.scanned} files under ${CODE_ROOTS.join(", ")}; ${report.terms.private.length} private + ${report.terms.public.length} sanitized identity terms; ${report.declaredRuntime} file(s) in declared runtime-debt dirs`);
  for (const f of blocking) console.log(`  ✗ [${f.check}] ${f.file} — ${f.detail}`);
  const kind = (f: Finding) => f.detail.split(" — ")[0]!.replace(/"[^"]*"/, "…");
  const byKind = new Map<string, number>();
  for (const f of info) byKind.set(kind(f), (byKind.get(kind(f)) ?? 0) + 1);
  for (const [k, n] of byKind) console.log(`  · info ×${n}: ${k}`);
  if (argv.includes("--verbose")) for (const f of info) console.log(`    · [${f.check}] ${f.file} — ${f.detail}`);
  if (report.declaredRuntime) for (const d of RUNTIME_DEBT) console.log(`  ~ runtime debt: ${d.prefix} — ${d.reason}`);
  if (blocking.length) console.log(`❌ ${blocking.length} blocking finding(s)`);
  if (report.unreadable.length) console.log(`❌ scan incomplete: ${report.unreadable.length} unreadable path(s)`);
  if (code === 0) console.log("✅ clean: code directories hold only tracked files and build output; no private identity in code");
  process.exit(code);
}
