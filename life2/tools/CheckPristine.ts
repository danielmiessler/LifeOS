#!/usr/bin/env bun
// Exit 0 iff nothing under LifeOS/ or .github/ differs from --base.
const args = process.argv.slice(2);
const i = args.indexOf("--base");
const base = i >= 0 ? args[i + 1] : undefined;
if (!base) {
  console.error("usage: CheckPristine.ts --base <commit>");
  process.exit(2);
}
const r = Bun.spawnSync(["git", "diff", "--name-only", base, "--", "LifeOS", ".github"]);
if (r.exitCode !== 0) {
  console.error(r.stderr.toString().trim());
  process.exit(2);
}
const changed = r.stdout.toString().split("\n").filter(Boolean);
if (changed.length) {
  console.log(changed.join("\n"));
  process.exit(1);
}
