/**
 * The worker brief for one unit: the issue's full comment thread, the repo's own agent rules read from the
 * standing clone at origin/main, and the principal's per-repo rules file. Each part is included whenever it exists.
 */
import { existsSync, readFileSync } from "node:fs";
import type { Runner } from "./act";
import type { Unit } from "./ledger";
import type { RepoOrchestration } from "./orchestrate-config";
import { draftedDoneCheck, SABOTAGE_NAME } from "./pr-evidence";
import { verifyBrief } from "./verify";

export const TEST_ONLY_PROOF = "## Test-only proof\n\n" +
  'If the complete PR only adds or changes tests, include "sabotage_patch" in the final JSON line of your report. Its value is a JSON string containing a minimal git diff against the base that breaks the behavior under test. Change existing source only. Capture the diff with its final newline and restore the source before finishing. Never leave the sabotage or a patch file in the checkout. Fleet will run the changed tests with the sabotage (must fail) and again without it (must pass). ' + SABOTAGE_NAME;

/** Tells a builder which tests its checkout cannot run. Empty when the repo lists none. */
export const macTestsBrief = ({ macTests }: RepoOrchestration): string[] => macTests?.length ? ["## Tests that run only on the Mac\n\n" +
  `Tests matching these patterns cannot run in this checkout: ${macTests.map(p => `\`${p}\``).join(", ")}. Do not run them here, and do not edit one unless the task asks for it. If your change makes one out of date, say so in your report. Prove your change with a test that runs here.`] : [];

export type Brief = { text: string; agentRules: string[]; userRules?: string };
type Comment = { author?: { login?: string } | null; createdAt?: string; body?: string };
type Thread = { title: string; body: string; url: string; author?: { login?: string } | null; createdAt?: string; comments?: Comment[] };

/** Agent rule files a repo keeps for coding agents, at its root, under .github, or beside the files a unit touches. */
export function agentRuleFiles(tree: string[], files: string[]): string[] {
  const dirs = new Set([""]);
  for (const file of files) {
    const parts = file.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join("/") + "/");
  }
  return tree.filter(path => {
    if (path === ".github/copilot-instructions.md") return true;
    if (path.startsWith(".github/instructions/") && path.endsWith(".md")) return true;
    const slash = path.lastIndexOf("/") + 1;
    return (path.slice(slash) === "AGENTS.md" || path.slice(slash) === "CLAUDE.md") && dirs.has(path.slice(0, slash));
  }).sort();
}

const who = (author: Thread["author"]) => `@${author?.login ?? "ghost"}`;

export async function buildBrief(unit: Unit, repos: RepoOrchestration[], runner: Runner): Promise<Brief> {
  const slug = unit.key.split("#")[0]!;
  const repo = repos.find(r => r.repo.toLowerCase() === slug.toLowerCase());
  if (!repo) throw new Error(`${slug} is not in the orchestrate config`);
  if (unit.triage.verdict === "verify") return { text: verifyBrief(unit), agentRules: [] };
  const members = unit.members ?? [unit];
  const files = members.flatMap(m => m.triage.evidence?.files ?? []);
  const threads = await Promise.all(members.map(async member => {
    const number = member.key.split("#")[1]!;
    const thread: Thread = JSON.parse(await runner("gh", ["issue", "view", number, "--repo", slug, "--json", "title,body,url,author,createdAt,comments"]));
    return { member, thread };
  }));
  const sha = (await runner("git", ["-C", repo.clone, "rev-parse", "origin/main"])).trim();
  const tree = (await runner("git", ["-C", repo.clone, "ls-tree", "-r", "--name-only", "origin/main"])).split("\n").filter(Boolean);
  const agentRules = agentRuleFiles(tree, files);
  const ruleTexts = await Promise.all(agentRules.map(path => runner("git", ["-C", repo.clone, "show", `origin/main:${path}`])));
  const userRules = repo.rulesFile && existsSync(repo.rulesFile) ? readFileSync(repo.rulesFile, "utf8") : undefined;

  const sections = unit.members ? [
    `# Fleet unit ${members.map(m => m.key).join(", ")}`,
    `Resolve all ${members.length} issues together in ${slug}. Meet every done check.`,
  ] : [];
  for (const { member, thread } of threads) {
    const evidence = member.triage.evidence;
    sections.push(
      unit.members ? `## ${member.key} — ${thread.title}` : `# Fleet unit ${member.key}: ${thread.title}`,
      thread.url,
      ...(unit.members ? [] : ["## Task", `Resolve the issue below in ${slug}.`]),
      `Files expected: ${evidence?.files.join(", ") || "not named by triage"}`,
      draftedDoneCheck(member) ?? `Done check: ${evidence?.doneCheck ?? "not named by triage"}`,
      "## Issue thread",
      `### ${who(thread.author)} opened ${thread.createdAt ?? ""}`.trimEnd(),
      thread.body || "(no description)",
      ...(thread.comments ?? []).flatMap(c => [`### ${who(c.author)} commented ${c.createdAt ?? ""}`.trimEnd(), c.body ?? ""]),
    );
  }
  if (agentRules.length) {
    sections.push(`## Repo agent rules (origin/main ${sha.slice(0, 12)})`);
    agentRules.forEach((path, i) => sections.push(`### ${path}`, ruleTexts[i]!.trimEnd()));
  }
  if (userRules !== undefined) sections.push(`## Principal's rules for ${slug}`, userRules.trimEnd());
  sections.push(...macTestsBrief(repo), TEST_ONLY_PROOF);
  return { text: sections.join("\n\n") + "\n", agentRules, ...(userRules !== undefined && { userRules: repo.rulesFile }) };
}
