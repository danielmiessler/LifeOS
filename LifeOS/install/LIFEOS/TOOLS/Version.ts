#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 * Version.ts — the one library for LifeOS version numbers.
 *
 * The scheme (LIFEOS/DOCUMENTATION/Ledger/LedgerSystem.md § The scheme) is four
 * levels, Major.Minor.Feature.Patch, since 2026-11-03:
 *   major    breaking change, the principal's call     resets minor, feature, patch
 *   minor    a release people can name ("8.5")         keeps feature, resets patch
 *   feature  one step per Deeds cap                    resets patch
 *   patch    fix or docs
 *
 * Legacy three-level values (the old Major.Feature.Patch) read as M.0.F.P, so
 * every old value sorts at or below the value it was converted to and old
 * installs still compare correctly against new releases.
 *
 * Tag order must come from compareVersions(), never git's `v:refname` sort:
 * git ranks v8.822.0 above v8.5.822.0 because it compares 822 with 5.
 *
 * CLI:
 *   bun Version.ts parse <v>            → JSON
 *   bun Version.ts bump <v> <level>     → next version
 *   bun Version.ts compare <a> <b>      → -1 | 0 | 1
 *   bun Version.ts convert <v>          → four-level form of a legacy value
 *   bun Version.ts latest <v...>        → highest version (tags with a leading v are fine)
 */

export type VersionLevel = "major" | "minor" | "feature" | "patch";

export interface Version {
  major: number;
  minor: number;
  feature: number;
  patch: number;
  /** true when the input was the legacy three-level form */
  legacy: boolean;
}

/** A four-level version, the only form new markers may carry. */
export const VERSION_RE = /^\d+\.\d+\.\d+\.\d+$/;
/** Legacy three-level form (read-only compatibility). */
export const LEGACY_VERSION_RE = /^\d+\.\d+\.\d+$/;
/** Either form, for readers that must accept old and new. */
export const ANY_VERSION_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
/** Unanchored source fragment for embedding in larger patterns (four-level first). */
export const VERSION_SRC = String.raw`\d+\.\d+\.\d+(?:\.\d+)?`;

export const LEVELS: readonly VersionLevel[] = ["major", "minor", "feature", "patch"];

/** Parse either form; a leading `v` is allowed. Returns null on anything else. */
export function parseVersion(input: string | null | undefined): Version | null {
  if (typeof input !== "string") return null;
  const s = input.trim().replace(/^v/, "");
  if (VERSION_RE.test(s)) {
    const [major, minor, feature, patch] = s.split(".").map(Number) as [number, number, number, number];
    return { major, minor, feature, patch, legacy: false };
  }
  if (LEGACY_VERSION_RE.test(s)) {
    const [major, feature, patch] = s.split(".").map(Number) as [number, number, number];
    return { major, minor: 0, feature, patch, legacy: true };
  }
  return null;
}

/** True only for a strict four-level value (optionally with a leading v). */
export function isFourLevel(input: string | null | undefined): boolean {
  return typeof input === "string" && VERSION_RE.test(input.trim().replace(/^v/, ""));
}

export function formatVersion(v: Pick<Version, "major" | "minor" | "feature" | "patch">): string {
  return `${v.major}.${v.minor}.${v.feature}.${v.patch}`;
}

function mustParse(input: string): Version {
  const v = parseVersion(input);
  if (!v) throw new Error(`not a LifeOS version: "${input}" (expected Major.Minor.Feature.Patch)`);
  return v;
}

/** Four-level form of any version (legacy M.F.P → M.0.F.P). */
export function toFourLevel(input: string): string {
  return formatVersion(mustParse(input));
}

/** -1 | 0 | 1. Throws on a value that is not a version. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const x = mustParse(a);
  const y = mustParse(b);
  for (const k of ["major", "minor", "feature", "patch"] as const) {
    if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  }
  return 0;
}

/** Next version for a level; output is always four-level. */
export function bumpVersion(current: string, level: VersionLevel): string {
  const v = mustParse(current);
  switch (level) {
    case "major": return formatVersion({ major: v.major + 1, minor: 0, feature: 0, patch: 0 });
    case "minor": return formatVersion({ major: v.major, minor: v.minor + 1, feature: v.feature, patch: 0 });
    case "feature": return formatVersion({ major: v.major, minor: v.minor, feature: v.feature + 1, patch: 0 });
    case "patch": return formatVersion({ major: v.major, minor: v.minor, feature: v.feature, patch: v.patch + 1 });
  }
}

/** The highest of a list of versions or tags (`v` prefixes allowed); non-versions are skipped. */
export function latestVersion(values: readonly string[]): string | null {
  let best: string | null = null;
  for (const raw of values) {
    if (!parseVersion(raw)) continue;
    if (best === null || compareVersions(raw, best) > 0) best = raw;
  }
  return best;
}

/** Sort ascending by version; non-versions are dropped. */
export function sortVersions(values: readonly string[]): string[] {
  return values.filter((s) => parseVersion(s)).sort((a, b) => compareVersions(a, b));
}

/** Short human name for a release: "8.5". */
export function releaseName(input: string): string {
  const v = mustParse(input);
  return `${v.major}.${v.minor}`;
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  try {
    switch (cmd) {
      case "parse": console.log(JSON.stringify(parseVersion(args[0] ?? ""))); break;
      case "bump": {
        const level = args[1] as VersionLevel;
        if (!LEVELS.includes(level)) throw new Error(`level must be one of ${LEVELS.join(" | ")}`);
        console.log(bumpVersion(args[0] ?? "", level));
        break;
      }
      case "compare": console.log(compareVersions(args[0] ?? "", args[1] ?? "")); break;
      case "convert": console.log(toFourLevel(args[0] ?? "")); break;
      case "latest": console.log(latestVersion(args) ?? ""); break;
      default:
        console.error("usage: bun Version.ts parse|bump|compare|convert|latest ...");
        process.exit(2);
    }
  } catch (e) {
    console.error(String((e as Error).message ?? e));
    process.exit(1);
  }
}
