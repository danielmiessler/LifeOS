#!/usr/bin/env bun
// Exit 0 iff nothing under LifeOS/ or .github/ differs from --base
// (tracked changes and untracked files both count). Works from any subdirectory.
const args = process.argv.slice(2);
const i = args.indexOf("--base");
const base = i >= 0 ? args[i + 1] : undefined;
if (!base) {
  console.error("usage: CheckPristine.ts --base <commit>");
  process.exit(2);
}
const git = (...a: string[]) => Bun.spawnSync(["git", ...a]);
const lines = (r: ReturnType<typeof git>) => r.stdout.toString().split("\n").filter(Boolean);

const top = git("rev-parse", "--show-toplevel");
if (top.exitCode !== 0) {
  console.error(top.stderr.toString().trim());
  process.exit(2);
}
const root = top.stdout.toString().trim();
const run = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: root });

const diff = run("diff", "--name-only", base, "--", "LifeOS", ".github");
const untracked = run("ls-files", "--others", "--exclude-standard", "--", "LifeOS", ".github");
for (const r of [diff, untracked]) {
  if (r.exitCode !== 0) {
    console.error(r.stderr.toString().trim());
    process.exit(2);
  }
}
const changed = [...new Set([...lines(diff), ...lines(untracked)])];
if (changed.length) {
  console.log(changed.join("\n"));
  process.exit(1);
}
