import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverTargets, type DeedsConfig } from "./VelocityDeeds";

// A stand-in gh that prints a fixed `gh repo list` answer (POSIX shell, so not on Windows).
function fakeGh(rows: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "deeds-gh-"));
  const json = join(dir, "repos.json"), bin = join(dir, "gh");
  writeFileSync(json, JSON.stringify(rows));
  writeFileSync(bin, `#!/bin/sh\ncat "${json}"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

const cfg: DeedsConfig = { owner: "o", since: "90d", exclude: [], roots: [], clone_dir: "/tmp/unused", limit: 10 };
const pushed = "2026-11-30T00:00:00Z";
const now = new Date("2026-12-01T00:00:00Z");

test.skipIf(process.platform === "win32")("an empty repo is not a target, so it never counts as a failed repo", () => {
  const bin = fakeGh([
    { name: "code", isPrivate: false, isFork: false, isArchived: false, isEmpty: false, pushedAt: pushed, defaultBranchRef: { name: "main" } },
    { name: "tracker", isPrivate: true, isFork: false, isArchived: false, isEmpty: true, pushedAt: pushed, defaultBranchRef: null },
  ]);
  expect(discoverTargets(cfg, bin, now).map((t) => t.name)).toEqual(["code"]);
});
