#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 * ProjectPush — may this session push this project repo itself? (Constitution § Permission Boundaries, P18)
 *
 * Work in a project that has an ISA is finished when the ISA and the code are pushed (ISASystem.md § The change
 * record). Since 2026-12-04 the session pushes requested work without asking when the push sends nothing public and
 * starts nothing: every push URL of the remote a plain push goes to is a GitHub repository GitHub confirms private
 * at that moment, and no workflow in the commit being pushed runs on a push. This tool answers those two questions. Whether the work was
 * asked for is the session's to know. It only reads; the push is the `git push <remote> <branch>` it prints, run
 * afterwards, so it still goes to the auto-mode judge like every outbound action.
 *
 *   bun ProjectPush.ts check [dir] [--json]
 * EXIT: 0 push it · 1 not under this row (the output names the row that applies) · 2 usage, or not a git repository
 *
 * A workflow that runs on push refuses even when it only tests: code cannot tell a test job from a deploy.
 * Not read: a host that builds from the repository on push (a Pages or Workers Builds git connection) lives outside
 * the checkout. A project that deploys that way says so in its ISA, and its push is a deploy (P6).
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { githubPrivate, githubSlug } from "./githooks/PrePush";

export interface PushVerdict {
  ok: boolean;
  repo: string;
  /** The remote and branch a plain push goes to, by git's own order (pushRemote, remote.pushDefault, the branch's remote, origin). */
  remote: string | null;
  branch: string | null;
  /** How many push URLs that remote has; the URLs themselves are never printed, since one can carry a credential. */
  urls: number;
  /** Why not, one sentence each; empty when ok. */
  reasons: string[];
}

export interface PushDeps {
  /** True: GitHub says the repository is private. False: it says it is not. Null: GitHub could not be asked. */
  isPrivate?: (slug: string) => boolean | null;
}

const git = (cwd: string, args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
};

/**
 * Does this workflow file run on a push? True as well when its `on:` cannot be found, so a file this reader does not
 * understand is never taken for one that stays quiet. Inside the `on:` block any entry named push counts, at any
 * depth and in block or flow form, so a rare false yes is possible and a false no is not the cheap mistake.
 */
export function runsOnPush(yaml: string): boolean {
  const lines = yaml.split("\n").map((l) => l.replace(/\s+#.*$/, "").trimEnd());
  const at = lines.findIndex((l) => /^(?:on|"on"|'on')\s*:/.test(l));
  if (at < 0) return true;
  const named = (text: string) => /(^|[\s\[{,"'-])push["']?\s*(?::|,|\]|\}|$)/.test(text);
  const inline = lines[at]!.replace(/^[^:]*:/, "").trim();
  if (inline) return named(inline);
  for (const l of lines.slice(at + 1)) {
    if (/^[^\s-]/.test(l)) break; // the next top-level key; a list may sit at the same indent as on:
    if (named(l)) return true;
  }
  return false;
}

/** The workflow files in the commit being pushed that run on a push, relative to the repo root. HEAD is read, never the working tree, so a sparse checkout hides nothing. */
export function pushWorkflows(repo: string): string[] {
  const ls = git(repo, ["ls-tree", "-r", "--name-only", "HEAD", "--", ".github/workflows"]);
  if (!ls.ok) return [".github/workflows (could not be read)"];
  return ls.out.split("\n").filter((f) => /\.ya?ml$/i.test(f)).sort().filter((f) => {
    const show = git(repo, ["show", `HEAD:${f}`]);
    return !show.ok || runsOnPush(show.out);
  });
}

export function check(dir: string, deps: PushDeps = {}): PushVerdict | null {
  const top = git(resolve(dir), ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.out) return null;
  const repo = top.out;
  const isPrivate = deps.isPrivate ?? githubPrivate;
  const reasons: string[] = [];
  const cfg = (key: string) => git(repo, ["config", "--get", key]).out;
  const branch = git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]).out || null;
  const remotes = git(repo, ["remote"]).out.split("\n").filter(Boolean);
  const remote = !branch ? null : cfg(`branch.${branch}.pushRemote`) || cfg("remote.pushDefault") || cfg(`branch.${branch}.remote`) || (remotes.includes("origin") ? "origin" : null);
  const urls = remote ? git(repo, ["remote", "get-url", "--push", "--all", remote]).out.split("\n").filter(Boolean) : [];
  if (!branch) reasons.push("HEAD is on no branch, so there is nothing a plain push would send.");
  else if (!urls.length) reasons.push("This branch has no remote to push to.");
  for (const url of urls) {
    const slug = githubSlug(url);
    if (!slug) { reasons.push(`A push URL of ${remote} is not a GitHub repository this check can confirm is private, so the push needs the principal's yes (P7).`); continue; }
    const answer = isPrivate(slug);
    if (answer === null) reasons.push(`GitHub could not be asked whether ${slug} is private, so it is not confirmed and the push needs the principal's yes (P7).`);
    else if (!answer) reasons.push(`${slug} is not a private repository: a push there publishes and needs the principal's yes (P7).`);
  }
  const flows = pushWorkflows(repo);
  if (flows.length) reasons.push(`A push starts ${flows.join(", ")}. A push that can deploy goes through the repo's gated deploy or the principal's "ship it" (P6).`);
  return { ok: reasons.length === 0, repo, remote, branch, urls: urls.length, reasons };
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const dir = rest.find((a) => !a.startsWith("--")) ?? process.cwd();
  if (cmd !== "check") { console.error("usage: ProjectPush.ts check [dir] [--json]"); process.exit(2); }
  const v = check(dir);
  if (!v) { console.error(`project push: ${dir} is not inside a git repository`); process.exit(2); }
  if (rest.includes("--json")) console.log(JSON.stringify(v, null, 1));
  else if (v.ok) console.log(`project push: ok. ${v.remote} is private on GitHub and no workflow runs on a push. Push requested work with: git push ${v.remote} ${v.branch} (P18).`);
  else for (const r of v.reasons) console.error(`project push: ${r}`);
  process.exit(v.ok ? 0 : 1);
}
