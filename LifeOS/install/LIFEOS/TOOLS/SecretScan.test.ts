import { test, expect, afterAll } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A stand-in for TruffleHog v3 on PATH. Like the real CLI it stops with "unknown long flag" (exit 1) on a flag it
// does not have, and otherwise reports no findings. Its flag list is the real one for `trufflehog filesystem`.
const dir = mkdtempSync(join(tmpdir(), "secretscan-test-"));
const bin = join(dir, "bin");
const target = join(dir, "target");
mkdirSync(bin);
mkdirSync(target);
writeFileSync(join(target, "a.txt"), "hello\n");
writeFileSync(join(bin, "trufflehog"), `#!/bin/sh
[ "$1" = "--version" ] && { echo "trufflehog 3.95.9"; exit 0; }
for a in "$@"; do
  case "$a" in
    --json|--no-update|--no-verification|--only-verified|--results=*) ;;
    --*) echo "trufflehog: error: unknown long flag '$a', try --help" >&2; exit 1 ;;
  esac
done
exit 0
`);
chmodSync(join(bin, "trufflehog"), 0o755);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function scan(...flags: string[]) {
  return Bun.spawnSync(["bun", join(import.meta.dir, "SecretScan.ts"), target, ...flags], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("--verify runs the scan instead of passing TruffleHog a flag it does not have", () => {
  const p = scan("--verify");
  expect(p.stderr.toString()).not.toContain("unknown long flag");
  expect(p.exitCode).toBe(0);
});

test("a plain scan still runs", () => {
  expect(scan().exitCode).toBe(0);
});
