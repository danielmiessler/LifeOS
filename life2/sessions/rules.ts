/**
 * agentsview path-prefix project rules, generated from the project list.
 * Pure: one rule per `work_paths` entry for one machine. A rule maps every session whose working directory is
 * under `prefix` to `project`, so agentsview's own `project` field carries the slug.
 */
import { expandHome } from "../lib/profile.ts";
import { normPath } from "./match.ts";

export interface ProjectRule {
  machine: string;
  prefix: string;
  project: string;
}

export interface Overlap {
  outer: string;
  inner: string;
}

const under = (path: string, base: string): boolean => path === base || path.startsWith(base + "/");

/**
 * Rules sorted longest prefix first. `~` is expanded against `home`; separators and dots are normalised the way the
 * session matcher does (case is kept, because agentsview compares prefixes case-sensitively, so /A/x and /a/x are two rules). A path listed twice
 * for the same slug yields one rule. Every pair of rules for different slugs where one prefix contains the other
 * (or both are equal), compared case-sensitively like agentsview is reported in `overlaps`: whether agentsview prefers the longest match is unverified.
 */
export function rulesFromProjects(
  projects: Array<{ slug: string; work_paths: string[] }>,
  machine: string,
  home: string,
): { rules: ProjectRule[]; overlaps: Overlap[] } {
  const seen = new Set<string>();
  const rules: ProjectRule[] = [];
  for (const p of projects) {
    for (const wp of p.work_paths) {
      const prefix = normPath(expandHome(wp.trim(), home.replaceAll("\\", "/")), undefined, true);
      if (prefix === "") continue;
      const key = `${p.slug}\0${prefix}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rules.push({ machine, prefix, project: p.slug });
    }
  }
  rules.sort((a, b) => b.prefix.length - a.prefix.length || a.prefix.localeCompare(b.prefix) || a.project.localeCompare(b.project));
  const overlaps: Overlap[] = [];
  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      const longer = rules[i]!;
      const shorter = rules[j]!;
      if (longer.project === shorter.project) continue;
      if (under(longer.prefix, shorter.prefix))
        overlaps.push({ outer: shorter.prefix, inner: longer.prefix });
    }
  }
  return { rules, overlaps };
}
