#!/usr/bin/env bun
/**
 * @version 1.0.1.0
 * PrePush.ts — a private LifeOS tree pushes only to a private repository (ISA 20261024-native-security).
 *
 * Replaces the per-call PublicPushGate, which parsed every Bash command for push shapes. Git calls this
 * on every push, whatever tool or spelling started it, with the remote's URL. The repository's
 * visibility is asked live from GitHub (`gh api repos/<owner>/<repo>`), never from a cache; anything
 * that is not a GitHub repository confirmed private refuses the push. One exception: a non-GitHub remote whose
 * URL is listed exactly in USER/CONFIG/push-remotes.json ({ "private_remotes": [...] }), the principal's own
 * backup hosts. A GitHub URL is never taken from the list; it is always asked live.
 *
 * Usage (from the git pre-push hook): bun PrePush.ts <remote-name> <remote-url>
 * EXIT: 0 private · 1 public, unknown, or the check could not complete.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { lifeosPath } from "../Paths";

/** owner/repo from a GitHub remote URL (ssh, https, ssh://), or null for anything else. */
export function githubSlug(url: string): string | null {
  const m = url.trim().match(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/(?:[^@/]+@)?github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * True: GitHub says the repository is private. False: it says it is not. Null: it could not be asked. The question
 * always goes to github.com, whatever GH_HOST says, because the slug came from a github.com URL: a private
 * repository of the same name on another host proves nothing about this one.
 */
export function githubPrivate(slug: string): boolean | null {
  const r = spawnSync("gh", ["api", `repos/${slug}`, "--jq", ".private"], { encoding: "utf8", timeout: 20_000, env: { ...process.env, GH_HOST: "github.com" } });
  if (r.status !== 0) return null;
  const v = (r.stdout ?? "").trim();
  return v === "true" ? true : v === "false" ? false : null;
}

/** True only for an exact entry in the principal's list; a missing or unreadable list allows nothing. */
function listedPrivate(url: string, path: string): boolean {
  try {
    const list = JSON.parse(readFileSync(path, "utf8"))?.private_remotes;
    return url !== "" && Array.isArray(list) && list.includes(url);
  } catch { return false; }
}

function refuse(why: string): number {
  process.stderr.write(`✗ lifeos-pre-push: ${why}\n  This tree is private LifeOS content and pushes only to a private GitHub repository.\n`);
  return 1;
}

export function main(argv: string[], listPath = lifeosPath("USER", "CONFIG", "push-remotes.json")): number {
  const [, url = ""] = argv;
  const slug = githubSlug(url);
  if (!slug && listedPrivate(url, listPath)) return 0;
  if (!slug) return refuse("the remote is not a GitHub repository this check can confirm is private.");
  const isPrivate = githubPrivate(slug);
  if (isPrivate === null) return refuse("could not confirm the remote is private (gh api failed).");
  if (!isPrivate) return refuse("the remote is not a private repository.");
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
